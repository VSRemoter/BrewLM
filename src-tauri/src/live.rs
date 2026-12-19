//! Studio "Live": a real-time voice conversation over OpenRouter's realtime
//! WebSocket (wss://openrouter.ai/api/alpha/realtime).
//!
//! A WebView can't put an `Authorization` header on a WebSocket, and OpenRouter
//! offers no browser token during its alpha, so the socket is opened here and
//! its text frames are passed to and from the page (src/lib/live.ts). Nothing
//! is stored; the key is the user's own and goes only to OpenRouter.

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::ipc::Channel;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

/// The only place the key may be sent.
const REALTIME_URL: &str = "wss://openrouter.ai/api/alpha/realtime";

/// What the page hears about one session.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LiveEvent {
    /// The socket is open; the page may send `session.start`.
    Open,
    /// One text frame from the server, as sent.
    Message { text: String },
    /// The socket closed (by either side) or failed to open.
    Closed { code: u16, reason: String },
}

fn sessions() -> &'static Mutex<HashMap<u32, UnboundedSender<Message>>> {
    static S: OnceLock<Mutex<HashMap<u32, UnboundedSender<Message>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// OpenRouter's realtime URL for `model` (the only URL `live_open` accepts).
pub fn realtime_url(model: &str) -> Result<String, String> {
    let model = model.trim();
    if model.is_empty() || !model.chars().all(|c| c.is_ascii_alphanumeric() || "-._/:".contains(c)) {
        return Err(format!("Not a model id: {model:?}"));
    }
    Ok(format!("{REALTIME_URL}?model={model}"))
}

/// OpenRouter's own message in a refusal body. The body arrives raw, so a
/// chunked reply still has its length lines ("62\r\n{...}\r\n0"): read the
/// JSON between the first `{` and the last `}`.
fn refusal_detail(body: &str) -> String {
    let json = match (body.find('{'), body.rfind('}')) {
        (Some(a), Some(b)) if b > a => &body[a..=b],
        _ => "",
    };
    serde_json::from_str::<serde_json::Value>(json)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .and_then(|m| m.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| if json.is_empty() { body.trim().chars().take(300).collect() } else { String::new() })
}

/// Plain words for a refused connect (the status codes OpenRouter documents).
fn refused(status: u16, body: &str) -> String {
    let detail = refusal_detail(body);
    let detail = detail.trim();
    if status == 403 && detail.to_ascii_lowercase().contains("moderation") {
        return format!(
            "OpenRouter has turned off realtime voice for this account: \"{detail}\" OpenRouter requires moderation on some accounts, and realtime can't run under it. Check your account's guardrail and moderation settings at openrouter.ai, or ask OpenRouter support to lift it."
        );
    }
    let what = match status {
        400 => "OpenRouter refused the request",
        401 => "OpenRouter didn't accept the API key",
        402 => "Not enough OpenRouter credit (a live session holds $0.50 while it runs)",
        403 => "OpenRouter won't let this key use realtime voice (it runs only in the Global region, and keys with guardrails or moderation presets are refused)",
        429 => "Too many live sessions at once, or too many started in the last minute",
        _ => "OpenRouter refused the connection",
    };
    if detail.is_empty() {
        format!("{what} (HTTP {status}).")
    } else {
        format!("{what} (HTTP {status}): {detail}")
    }
}

/// Open a live session. Events arrive on `on_event`; returns the id that
/// `live_send` and `live_close` take.
#[tauri::command]
pub async fn live_open(model: String, key: String, on_event: Channel<LiveEvent>) -> Result<u32, String> {
    let key = key.trim().to_owned();
    if key.is_empty() {
        return Err("Live needs an OpenRouter API key.".into());
    }
    let mut req = realtime_url(&model)?.into_client_request().map_err(|e| e.to_string())?;
    let auth = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| "The API key has characters a header can't carry.".to_string())?;
    req.headers_mut().insert("Authorization", auth);
    req.headers_mut().insert("HTTP-Referer", HeaderValue::from_static("https://brewlm.com"));
    req.headers_mut().insert("X-Title", HeaderValue::from_static("BrewLM"));

    let (ws, _) = match tokio_tungstenite::connect_async(req).await {
        Ok(ok) => ok,
        Err(WsError::Http(resp)) => {
            let body = resp.body().as_ref().map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
            return Err(refused(resp.status().as_u16(), &body));
        }
        Err(e) => return Err(format!("Couldn't reach OpenRouter's realtime service: {e}")),
    };

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = unbounded_channel::<Message>();
    sessions().lock().unwrap().insert(id, tx);
    let (mut sink, mut stream) = ws.split();
    let _ = on_event.send(LiveEvent::Open);

    // Page → server.
    tauri::async_runtime::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let closing = matches!(msg, Message::Close(_));
            if sink.send(msg).await.is_err() || closing {
                break;
            }
        }
        let _ = sink.close().await;
    });

    // Server → page.
    tauri::async_runtime::spawn(async move {
        let mut code = 1006u16;
        let mut reason = String::from("connection_lost");
        while let Some(frame) = stream.next().await {
            match frame {
                Ok(Message::Text(t)) => {
                    if on_event.send(LiveEvent::Message { text: t.to_string() }).is_err() {
                        break; // the page is gone
                    }
                }
                Ok(Message::Close(c)) => {
                    if let Some(c) = c {
                        code = c.code.into();
                        reason = c.reason.to_string();
                    } else {
                        code = 1000;
                        reason.clear();
                    }
                    break;
                }
                Ok(_) => {} // pings are answered by tungstenite; no binary frames are expected
                Err(e) => {
                    reason = e.to_string();
                    break;
                }
            }
        }
        sessions().lock().unwrap().remove(&id);
        let _ = on_event.send(LiveEvent::Closed { code, reason });
    });

    Ok(id)
}

/// Send one text frame (a JSON event) to the session.
#[tauri::command]
pub fn live_send(id: u32, text: String) -> Result<(), String> {
    let map = sessions().lock().unwrap();
    let tx = map.get(&id).ok_or("The live session has ended.")?;
    tx.send(Message::Text(text.into())).map_err(|_| "The live session has ended.".to_string())
}

/// Close the socket now (the page sends `session.close` first when it can).
#[tauri::command]
pub fn live_close(id: u32) {
    if let Some(tx) = sessions().lock().unwrap().remove(&id) {
        let _ = tx.send(Message::Close(Some(CloseFrame { code: CloseCode::Normal, reason: "client_closed".into() })));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_takes_model_ids_only() {
        assert_eq!(realtime_url("openai/gpt-live-1").unwrap(), "wss://openrouter.ai/api/alpha/realtime?model=openai/gpt-live-1");
        assert!(realtime_url("").is_err());
        assert!(realtime_url("a&key=x").is_err());
        assert!(realtime_url("x y").is_err());
    }

    #[test]
    fn refusals_read_plainly() {
        assert!(refused(402, "").starts_with("Not enough OpenRouter credit"));
        assert!(refused(403, r#"{"error":{"message":"nope"}}"#).ends_with(": nope"));
    }

    #[test]
    fn chunked_bodies_lose_their_length_lines() {
        let body = "62\r\n{\"error\":{\"message\":\"Realtime is not available for accounts that require moderation.\",\"code\":403}}\r\n0\r\n\r\n";
        assert_eq!(refusal_detail(body), "Realtime is not available for accounts that require moderation.");
        let msg = refused(403, body);
        assert!(msg.starts_with("OpenRouter has turned off realtime voice for this account"));
        assert!(!msg.contains("62"));
    }
}
