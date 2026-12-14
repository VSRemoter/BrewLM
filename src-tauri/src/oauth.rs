//! Browser sign-in for AI providers (OpenRouter's PKCE flow, see
//! src/lib/openRouterConnect.ts): the browser is sent back to a one-off
//! listener on this computer with a code, which the app swaps for a key.
//!
//! The listener only answers on the loopback address, only accepts the
//! callback carrying the `state` this attempt made up, and stops after one
//! success, a cancel, a newer attempt, or ten minutes (when codes expire).
//! The code alone is useless to anything else on the machine: exchanging it
//! takes the verifier, which never leaves the app.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tauri::Emitter;

const LIFETIME: Duration = Duration::from_secs(600);

/// The attempt being waited for; a newer one (or a cancel) makes older listeners stop.
static ATTEMPT: AtomicU64 = AtomicU64::new(0);

/// Start waiting for the browser; returns the port for the callback address.
/// The code arrives as an "oauth-code" event.
#[tauri::command]
pub fn oauth_listen(app: tauri::AppHandle, state: String) -> Result<u16, String> {
    if state.len() < 16 {
        return Err("state too short".into());
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let attempt = ATTEMPT.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let until = Instant::now() + LIFETIME;
        while Instant::now() < until && ATTEMPT.load(Ordering::SeqCst) == attempt {
            match listener.accept() {
                Ok((stream, _)) => {
                    if let Some(code) = answer(stream, &state) {
                        // A cancel may have come in while the page was loading.
                        if ATTEMPT.load(Ordering::SeqCst) == attempt {
                            let _ = app.emit("oauth-code", code);
                            crate::show_main_window(&app);
                        }
                        return;
                    }
                }
                Err(_) => std::thread::sleep(Duration::from_millis(120)),
            }
        }
    });
    Ok(port)
}

/// Stop waiting (the user gave up, or is pasting a code instead).
#[tauri::command]
pub fn oauth_cancel() {
    ATTEMPT.fetch_add(1, Ordering::SeqCst);
}

/// Reply to one request; the code when it was our callback.
fn answer(mut stream: TcpStream, state: &str) -> Option<String> {
    // Accepted sockets can inherit non-blocking mode (macOS, Windows).
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    // The request line is all that matters; browsers send it in the first packet or two.
    while !head.windows(2).any(|w| w == b"\r\n") && head.len() < 8192 {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&head);
    let code = callback_code(text.lines().next().unwrap_or(""), state);
    let (status, title, body) = if code.is_some() {
        ("200 OK", "You're connected", "You can close this page and go back to BrewLM.")
    } else {
        ("404 Not Found", "Nothing here", "Go back to BrewLM and try connecting again.")
    };
    let html = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\">\
         <title>BrewLM</title><style>body{{font:16px/1.5 system-ui,sans-serif;background:#fff8f3;color:#2b1709;display:grid;\
         place-items:center;min-height:90vh;margin:0;text-align:center}}h1{{font-size:24px;margin:0 0 8px}}p{{margin:0;color:#76503e}}\
         </style><main><h1>{title}</h1><p>{body}</p></main></html>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.flush();
    code
}

/// The code in `GET /callback?code=…&state=… HTTP/1.1`, when the state is ours.
fn callback_code(request_line: &str, state: &str) -> Option<String> {
    let mut parts = request_line.split(' ');
    if parts.next()? != "GET" {
        return None;
    }
    let query = parts.next()?.strip_prefix("/callback?")?;
    let mut code = None;
    let mut ours = false;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("code", v)) => code = Some(v.to_string()),
            Some(("state", v)) => ours = v == state,
            _ => {}
        }
    }
    // Codes are plain tokens: anything else isn't one, and is never passed on.
    code.filter(|c| ours && !c.is_empty() && c.len() <= 512 && c.chars().all(|c| c.is_ascii_alphanumeric() || "-_.~".contains(c)))
}

#[cfg(test)]
mod tests {
    use super::callback_code;

    const STATE: &str = "abcdefghijklmnop";

    #[test]
    fn takes_the_code_from_our_callback() {
        let line = format!("GET /callback?code=auth_1-2&state={STATE} HTTP/1.1");
        assert_eq!(callback_code(&line, STATE).as_deref(), Some("auth_1-2"));
    }

    #[test]
    fn refuses_anything_else() {
        for line in [
            "GET /callback?code=x HTTP/1.1".to_string(),
            "GET /callback?code=x&state=someone-elses HTTP/1.1".to_string(),
            format!("GET /callback?state={STATE} HTTP/1.1"),
            format!("GET /callback?code=&state={STATE} HTTP/1.1"),
            format!("GET /callback?code=%3Cscript%3E&state={STATE} HTTP/1.1"),
            format!("POST /callback?code=x&state={STATE} HTTP/1.1"),
            format!("GET /favicon.ico?code=x&state={STATE} HTTP/1.1"),
            String::new(),
        ] {
            assert_eq!(callback_code(&line, STATE), None, "{line}");
        }
    }
}
