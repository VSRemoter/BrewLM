import { ArrowLeftRight, ExternalLink, Play, Plus, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { isSpeechModel, listLocalModels, listLocalVoices, LOCAL_TTS_VOICES, localHostVoices, normalizeBaseUrl } from "../../lib/local";
import { deleteKokoro, downloadKokoro, KOKORO_DOWNLOAD_MB, KOKORO_VOICES, kokoroReady } from "../../lib/builtinKokoro";
import { speakLocalSample } from "../../lib/tts";
import { platform } from "../../platform";
import { SelectMenu, Spinner } from "../ui";
import { LIVE_MODELS, LIVE_VOICES, liveVoiceLabel } from "../../lib/liveConfig";
import {
  builtInVoices,
  LOCAL_TTS_PRESETS,
  OPENROUTER_TTS_VOICES,
  DEFAULT_TTS_MODELS,
  findVoice,
  hostVoice,
  loadTtsModelList,
  loadVoiceList,
  saveTtsModelList,
  saveVoiceList,
  TTS_PROVIDER_LABELS,
  voiceLabel,
  type Host,
  type SavedVoice,
  type VoiceProvider,
  voicesNeedIds,
} from "../../lib/settings";
import { BrewLmAiStatusRow, useAiOffered, useLiveOpen } from "./BrewLmAi";
import type { Settings, TtsProvider } from "../../lib/types";
import { Card, Footnote, ModelIdInput, Row, SavedModelList, SectionTitle } from "./controls";

type SectionProps = {
  provider: VoiceProvider;
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
  /** Voice names to offer in the add box (Local: what the server reported). */
  suggest?: string[];
};

const HOST_FIELD: Record<Host, "ttsVoiceAlex" | "ttsVoiceSam"> = { Alex: "ttsVoiceAlex", Sam: "ttsVoiceSam" };
const HOST_LABEL: Record<Host, string> = { Alex: "Host", Sam: "Co-Host" };

/** TTS model box + saved list for one TTS provider ("" = the provider default). */
function TtsModelPicker({ provider, settings, patch }: SectionProps) {
  const [list, setList] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    loadTtsModelList(provider).then((l) => !cancelled && setList(l));
    return () => {
      cancelled = true;
    };
  }, [provider]);
  const value = settings.ttsModel;
  const active = value.trim() || DEFAULT_TTS_MODELS[provider];
  const add = () => {
    const m = value.trim();
    if (!m || list.includes(m)) return;
    const next = [...list, m];
    setList(next);
    saveTtsModelList(provider, next);
  };
  const remove = (m: string) => {
    const next = list.filter((x) => x !== m);
    setList(next);
    saveTtsModelList(provider, next);
    if (active === m) patch({ ttsModel: next[0] ?? "" });
  };
  return (
    <div data-setting="tts-model">
      <label className="mb-1.5 block text-[12.5px] font-medium text-ink-2">TTS model</label>
      <ModelIdInput
        value={value}
        onChange={(v) => patch({ ttsModel: v })}
        onAdd={add}
        canAdd={!!value.trim() && !list.includes(value.trim())}
        placeholder={DEFAULT_TTS_MODELS[provider]}
        addTitle="Save to your TTS model list"
      />
      <SavedModelList
        title="Saved TTS models"
        models={list}
        active={active}
        onPick={(m) => patch({ ttsModel: m })}
        onRemove={remove}
      />
    </div>
  );
}

/**
 * Saved voices for one TTS provider: each row toggles Host / Co-host, plus a
 * swap button. ElevenLabs voices are a name + voice ID; OpenAI and OpenRouter
 * only accept their built-in voice names.
 */
function VoiceLibrary({ provider, settings, patch, suggest }: SectionProps) {
  const [list, setList] = useState<SavedVoice[]>([]);
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadVoiceList(provider).then((l) => !cancelled && setList(l));
    setName("");
    setId("");
    setError(null);
    return () => {
      cancelled = true;
    };
  }, [provider]);

  const builtIn = builtInVoices(provider);
  const needsId = voicesNeedIds(provider);
  /** Autocomplete for the name box: the only valid voices (OpenAI), the server's (Local) or gpt-audio's starters (OpenRouter). */
  const suggestions = needsId ? null : (builtIn ?? suggest ?? (provider === "local" ? LOCAL_TTS_VOICES : OPENROUTER_TTS_VOICES));
  const current: Record<Host, string> = { Alex: hostVoice(settings, "Alex"), Sam: hostVoice(settings, "Sam") };
  const assign = (host: Host, voiceId: string) => patch({ [HOST_FIELD[host]]: voiceId });

  const save = (next: SavedVoice[]) => {
    setList(next);
    saveVoiceList(provider, next);
  };

  const add = () => {
    setError(null);
    const n = name.trim();
    if (!n) return;
    if (!needsId) {
      if (/\s/.test(n)) {
        setError("Voice names have no spaces — use the exact value from the model's page, e.g. voice_3150.");
        return;
      }
      const match = builtIn ? builtIn.find((v) => v.toLowerCase() === n.toLowerCase()) : n;
      if (!match) {
        setError(`${TTS_PROVIDER_LABELS[provider]} has no voice “${n}”. Its voices: ${builtIn?.join(", ")}.`);
        return;
      }
      if (findVoice(list, match)) {
        setError(`“${match}” is already in your list.`);
        return;
      }
      save([...list, { name: match, id: match }]);
    } else {
      const v = id.trim();
      if (!v) {
        setError("Paste the voice ID too — find it on the voice's page in ElevenLabs.");
        return;
      }
      if (/\s/.test(v)) {
        setError("Voice IDs have no spaces, e.g. 21m00Tcm4TlvDq8ikWAM.");
        return;
      }
      if (list.some((x) => x.name.toLowerCase() === n.toLowerCase())) {
        setError(`You already have a voice named “${n}”.`);
        return;
      }
      save([...list, { name: n, id: v }]);
    }
    setName("");
    setId("");
  };

  const inputClass =
    "w-full rounded-lg border border-edge bg-panel px-3 py-2 text-[12.5px] outline-none placeholder:text-ink-3 focus:border-ink-3";

  return (
    <div data-setting="voices">
      <div className="mb-1.5 flex items-center justify-between">
        <label className="text-[12.5px] font-medium text-ink-2">Voices</label>
        <button
          onClick={() => patch({ ttsVoiceAlex: current.Sam, ttsVoiceSam: current.Alex })}
          title="Swap the Host and Co-Host voices"
          className="flex items-center gap-1 text-[12px] text-ink-3 transition-colors hover:text-ink"
        >
          <ArrowLeftRight size={12} strokeWidth={2} />
          Swap
        </button>
      </div>
      <p className="mb-2 text-[12px] text-ink-3">
        Host: <span className="font-medium text-ink-2">{current.Alex ? voiceLabel(list, current.Alex) : "not set"}</span>
        {" · "}Co-Host: <span className="font-medium text-ink-2">{current.Sam ? voiceLabel(list, current.Sam) : "not set"}</span>
      </p>
      {list.length > 0 && (
        <div className="max-h-56 divide-y divide-edge-soft overflow-y-auto rounded-lg border border-edge">
          {list.map((v) => (
            <div key={`${v.name}:${v.id}`} className="group flex items-center gap-2 px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">
                {v.name}
                {v.id !== v.name && <span className="ml-2 font-mono text-[11px] text-ink-3">{v.id}</span>}
              </span>
              {(Object.keys(HOST_FIELD) as Host[]).map((h) => {
                const on = current[h] === v.id;
                return (
                  <button
                    key={h}
                    onClick={() => assign(h, v.id)}
                    aria-pressed={on}
                    title={on ? `${HOST_LABEL[h]} voice` : `Use for the ${HOST_LABEL[h].toLowerCase()}`}
                    className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      on ? "bg-accent text-accent-ink" : "text-ink-3 hover:bg-hover hover:text-ink"
                    }`}
                  >
                    {HOST_LABEL[h]}
                  </button>
                );
              })}
              <button
                onClick={() => save(list.filter((x) => x !== v))}
                aria-label={`Remove ${v.name}`}
                title="Remove"
                className="shrink-0 rounded-full p-1 text-ink-3 opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover:opacity-100"
              >
                <X size={12} strokeWidth={2.5} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="mt-2 flex gap-1.5">
        <input
          list={suggestions ? `voices-${provider}` : undefined}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
          placeholder={
            builtIn
              ? "Voice name, e.g. coral"
              : needsId
                ? "Name, e.g. Rachel"
                : provider === "local"
                  ? "Voice, e.g. af_heart"
                  : "Voice, e.g. nova or voice_3150"
          }
          className={inputClass}
        />
        {suggestions ? (
          <datalist id={`voices-${provider}`}>
            {suggestions
              .filter((b) => !findVoice(list, b))
              .map((b) => (
                <option key={b} value={b} />
              ))}
          </datalist>
        ) : (
          <input
            value={id}
            onChange={(e) => setId(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
            placeholder="Voice ID"
            className={`${inputClass} font-mono`}
          />
        )}
        <button
          onClick={add}
          disabled={!name.trim()}
          title="Save to your voices"
          className="flex shrink-0 items-center gap-1 rounded-lg border border-edge bg-panel px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-40"
        >
          <Plus size={12} strokeWidth={2.5} />
          Add
        </button>
      </div>
      {error && <p className="mt-1.5 text-[11.5px] text-danger">{error}</p>}
      <p className="mt-1.5 text-[11.5px] text-ink-3">
        {builtIn
          ? "Add back any built-in voice you removed. In chat: /voicehost, /voicecohost, /voice swap."
          : needsId
            ? "Voice IDs are on each voice's page at elevenlabs.io. In chat: /voice add <name> <id>, /voicehost, /voicecohost, /voice swap."
            : provider === "local"
              ? "Voices depend on your speech server; Test connection adds the ones it reports. A voice it doesn't have is swapped for one it does. In chat: /voicehost <voice>, /voicecohost <voice>, /voice swap."
              : "Voices depend on the TTS model: gpt-audio uses alloy, nova, onyx…; other models list theirs on their OpenRouter page (Voxtral TTS 3 has voice_3150, for example). In chat: /voicehost <voice>, /voicecohost <voice>, /voice swap."}
      </p>
    </div>
  );
}

type SpeechConnection =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "ok"; models: number; voices: number | null }
  | { state: "error"; message: string };

/**
 * Local speech server: address, presets, optional key and a connection test.
 * A successful test saves the server's speech models and voices to the lists
 * below and fixes picks the server doesn't have.
 */
function LocalSpeechServer({
  settings,
  patch,
  onLoaded,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
  onLoaded: (voices: string[] | null) => void;
}) {
  const [conn, setConn] = useState<SpeechConnection>({ state: "idle" });
  const [sample, setSample] = useState<{ host: Host; state: "playing" | "loading" } | { error: string } | null>(null);
  const activePreset = LOCAL_TTS_PRESETS.find((p) => p.url === settings.localTtsBaseUrl)?.id ?? "custom";

  const test = async (baseUrl = settings.localTtsBaseUrl, key = settings.localTtsKey) => {
    setConn({ state: "testing" });
    let models: string[] = [];
    let modelError = "";
    try {
      models = await listLocalModels({ baseUrl, key });
    } catch (e) {
      modelError = e instanceof Error ? e.message : String(e);
    }
    const voices = await listLocalVoices({ baseUrl, key });
    // Some speech servers have no model list; a voice list is proof enough they're there.
    if (modelError && !voices) {
      setConn({ state: "error", message: modelError });
      return;
    }
    const speech = models.filter(isSpeechModel);
    const next: Partial<Settings> = {};
    const model = settings.ttsModel.trim() || DEFAULT_TTS_MODELS.local;
    if (speech.length && !models.includes(model)) next.ttsModel = speech[0];
    if (speech.length) {
      const saved = await loadTtsModelList("local");
      await saveTtsModelList("local", [...new Set([...saved, ...speech])]);
    }
    if (voices) {
      const saved = await loadVoiceList("local");
      const have = new Set(saved.map((v) => v.id));
      // Starter voices the server doesn't have would only fail: keep the user's own, add the server's.
      const kept = saved.filter((v) => voices.includes(v.id) || !LOCAL_TTS_VOICES.includes(v.id));
      await saveVoiceList("local", [...kept, ...voices.filter((v) => !have.has(v)).map((v) => ({ name: v, id: v }))]);
      const hosts = localHostVoices({ Alex: settings.ttsVoiceAlex.trim(), Sam: settings.ttsVoiceSam.trim() }, voices);
      if (hosts.Alex !== settings.ttsVoiceAlex.trim()) next.ttsVoiceAlex = hosts.Alex;
      if (hosts.Sam !== settings.ttsVoiceSam.trim()) next.ttsVoiceSam = hosts.Sam;
    }
    if (Object.keys(next).length) patch(next);
    onLoaded(voices);
    setConn({ state: "ok", models: speech.length || models.length, voices: voices?.length ?? null });
  };

  // Check the saved server once when the panel opens.
  useEffect(() => {
    if (settings.localTtsBaseUrl) void test();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const play = async (host: Host) => {
    setSample({ host, state: "loading" });
    try {
      const audio = new Audio(await speakLocalSample(settings, host));
      setSample({ host, state: "playing" });
      audio.onended = () => setSample(null);
      await audio.play();
    } catch (e) {
      setSample({ error: e instanceof Error ? e.message : String(e) });
    }
  };

  const fieldClass =
    "w-full rounded-lg border border-edge bg-panel px-3 py-2 font-mono text-[12.5px] outline-none placeholder:text-ink-3 focus:border-ink-3";
  const buttonClass =
    "flex items-center gap-1.5 rounded-lg border border-edge bg-panel px-3 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-40";

  return (
    <div className="flex flex-col gap-3.5">
      <div data-setting="speech-server">
        <label className="mb-1.5 block text-[12.5px] font-medium text-ink-2">Speech server</label>
        <div className="grid grid-cols-4 gap-1 rounded-lg border border-edge bg-canvas p-1">
          {LOCAL_TTS_PRESETS.map((p) => (
            <button
              key={p.id}
              onClick={() => {
                patch({ localTtsBaseUrl: p.url });
                void test(p.url);
              }}
              className={`rounded-md px-2 py-1.5 text-[12.5px] font-medium transition-colors ${
                activePreset === p.id ? "bg-panel text-ink shadow-sm" : "text-ink-3 hover:text-ink-2"
              }`}
            >
              {p.label}
            </button>
          ))}
          <span
            className={`rounded-md px-2 py-1.5 text-center text-[12.5px] font-medium ${
              activePreset === "custom" ? "bg-panel text-ink shadow-sm" : "text-ink-3"
            }`}
          >
            Custom
          </span>
        </div>
        <input
          value={settings.localTtsBaseUrl}
          onChange={(e) => patch({ localTtsBaseUrl: e.target.value })}
          onBlur={(e) => {
            const url = normalizeBaseUrl(e.target.value);
            if (url !== e.target.value) patch({ localTtsBaseUrl: url });
          }}
          placeholder="http://localhost:8880/v1"
          aria-label="Speech server address"
          className={`${fieldClass} mt-2`}
        />
        <p className="mt-1.5 text-[11.5px] text-ink-3">
          Any app on your computer that serves OpenAI's <code>/v1/audio/speech</code>, such as
          Kokoro-FastAPI, Speaches or LocalAI. Nothing leaves your computer.
        </p>
      </div>
      <div>
        <label className="mb-1.5 block text-[12.5px] font-medium text-ink-2">API key</label>
        <input
          type="password"
          value={settings.localTtsKey}
          onChange={(e) => patch({ localTtsKey: e.target.value })}
          placeholder="none"
          className={fieldClass}
        />
        <p className="mt-1.5 text-[11.5px] text-ink-3">Optional. Only needed if your server asks for one.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => void test()}
          disabled={!settings.localTtsBaseUrl.trim() || conn.state === "testing"}
          className={buttonClass}
        >
          {conn.state === "testing" ? <Spinner size={12} /> : <RefreshCw size={12} />}
          Test connection
        </button>
        {(["Alex", "Sam"] as Host[]).map((h) => {
          const busy = sample && "host" in sample && sample.host === h;
          return (
            <button
              key={h}
              onClick={() => void play(h)}
              disabled={!settings.localTtsBaseUrl.trim() || (!!sample && "host" in sample)}
              className={buttonClass}
            >
              {busy && sample.state === "loading" ? <Spinner size={12} /> : <Play size={12} />}
              Hear the {HOST_LABEL[h].toLowerCase()}
            </button>
          );
        })}
      </div>
      {conn.state === "ok" && (
        <p className="-mt-2 text-[12px] text-ok">
          Connected. {conn.models} {conn.models === 1 ? "model" : "models"}
          {conn.voices !== null ? `, ${conn.voices} ${conn.voices === 1 ? "voice" : "voices"}` : ""}.
          {conn.voices === null && " The server doesn't list its voices, so type the ones you want below."}
        </p>
      )}
      {conn.state === "error" && <p className="-mt-2 text-[12px] leading-relaxed text-danger">{conn.message}</p>}
      {sample && "error" in sample && <p className="-mt-2 text-[12px] leading-relaxed text-danger">{sample.error}</p>}
    </div>
  );
}

/**
 * The built-in voice (Kokoro-82M inside BrewLM): download it once, then hear
 * each host. Shown when local voices come from the built-in voice.
 */
function BuiltinVoice({ settings }: { settings: Settings }) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sample, setSample] = useState<{ host: Host; state: "playing" | "loading" } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void kokoroReady().then((r) => !cancelled && setReady(r));
    return () => {
      cancelled = true;
    };
  }, []);

  const download = async () => {
    setError(null);
    setProgress({ loaded: 0, total: 0 });
    try {
      await downloadKokoro((loaded, total) => setProgress({ loaded, total }));
      setReady(await kokoroReady());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProgress(null);
    }
  };

  const remove = async () => {
    await deleteKokoro();
    setReady(false);
  };

  const play = async (host: Host) => {
    setError(null);
    setSample({ host, state: "loading" });
    try {
      const audio = new Audio(await speakLocalSample(settings, host));
      setSample({ host, state: "playing" });
      audio.onended = () => setSample(null);
      await audio.play();
    } catch (e) {
      setSample(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const mb = (n: number) => Math.round(n / 1024 / 1024);
  const buttonClass =
    "flex items-center gap-1.5 rounded-lg border border-edge bg-panel px-3 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-40";

  return (
    <div className="flex flex-col gap-2.5" data-setting="builtin-voice">
      <p className="text-[11.5px] leading-relaxed text-ink-3">
        Kokoro, a small open voice model, runs inside BrewLM: no speech server to install, and nothing leaves your
        computer. English voices. On a recent computer an overview takes about as long to make as to listen to — a speech
        server on a graphics card is faster.
      </p>
      {ready === false && !progress && (
        <button onClick={() => void download()} className={`${buttonClass} self-start`}>
          Download the voice (about {KOKORO_DOWNLOAD_MB} MB)
        </button>
      )}
      {progress && (
        <div className="flex flex-col gap-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-canvas">
            <div
              className="h-full bg-accent transition-[width]"
              style={{ width: `${progress.total ? Math.min(100, (progress.loaded / progress.total) * 100) : 2}%` }}
            />
          </div>
          <p className="text-[11.5px] text-ink-3">
            Downloading… {mb(progress.loaded)} MB{progress.total ? ` of ${mb(progress.total)} MB` : ""}
          </p>
        </div>
      )}
      {ready && (
        <div className="flex flex-wrap items-center gap-2">
          {(["Alex", "Sam"] as Host[]).map((h) => (
            <button key={h} onClick={() => void play(h)} disabled={!!sample} className={buttonClass}>
              {sample?.host === h && sample.state === "loading" ? <Spinner size={12} /> : <Play size={12} />}
              Hear the {HOST_LABEL[h].toLowerCase()}
            </button>
          ))}
          <button onClick={() => void remove()} className="text-[12px] font-medium text-ink-3 hover:text-danger">
            Delete
          </button>
        </div>
      )}
      {ready && <p className="-mt-1 text-[12px] text-ok">Downloaded · kept on this computer only.</p>}
      {error && <p className="text-[12px] leading-relaxed text-danger">{error}</p>}
    </div>
  );
}

function KeyRow({
  label,
  link,
  value,
  placeholder,
  hint,
  onChange,
}: {
  label: string;
  link: string;
  value: string;
  placeholder: string;
  hint?: string;
  onChange: (v: string) => void;
}) {
  return (
    <div data-setting="tts-key">
      <div className="mb-1.5 flex items-center justify-between">
        <label className="text-[12.5px] font-medium text-ink-2">{label}</label>
        <a
          href={link}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1 text-[12px] text-link hover:underline"
        >
          Get a key <ExternalLink size={11} />
        </a>
      </div>
      <input
        type="password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-lg border border-edge bg-panel px-3 py-2 font-mono text-[12.5px] outline-none placeholder:text-ink-3 focus:border-ink-3"
      />
      {hint && <p className="mt-1.5 text-[11.5px] text-ink-3">{hint}</p>}
    </div>
  );
}

export default function AudioSection({
  settings,
  patch,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
}) {
  // BrewLM AI voices are listed once the server offers BrewLM AI to this account (or they're already picked).
  const aiOffered = useAiOffered();
  const liveOpen = useLiveOpen();
  const ttsProviders = (Object.keys(TTS_PROVIDER_LABELS) as TtsProvider[])
    .filter((p) => p !== "brewlm" || aiOffered || settings.ttsProvider === "brewlm")
    // Local voices run on the computer: the web app can't reach them.
    .filter((p) => p !== "local" || platform.kind === "desktop");
  /** Bumped after a local test saves new models and voices, so the lists reload. */
  const [loaded, setLoaded] = useState<{ version: number; voices: string[] | null }>({ version: 0, voices: null });
  return (
    <div>
      <SectionTitle title="Audio Voices" />

      <Card>
        <div className="py-3">
          <div
            data-setting="voice-provider"
            className="grid gap-1 rounded-lg border border-edge bg-canvas p-1"
            style={{ gridTemplateColumns: `repeat(${ttsProviders.length}, minmax(0, 1fr))` }}
          >
            {ttsProviders.map((p) => (
              <button
                key={p}
                // Model ids belong to one provider: start on the new one's default.
                onClick={() =>
                  p !== settings.ttsProvider &&
                  patch(
                    p === "local"
                      ? { ttsProvider: p, ttsModel: "", localTtsBaseUrl: settings.localTtsBaseUrl || LOCAL_TTS_PRESETS[0].url }
                      : { ttsProvider: p, ttsModel: "" }
                  )
                }
                className={`rounded-md px-2 py-1.5 text-[12.5px] font-medium transition-colors ${
                  settings.ttsProvider === p
                    ? "bg-panel text-ink shadow-sm"
                    : "text-ink-3 hover:text-ink-2"
                }`}
              >
                {TTS_PROVIDER_LABELS[p]}
              </button>
            ))}
          </div>

          {settings.ttsProvider === "system" && (
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
              Free and offline — the audio overview plays with your device's built-in voices, no
              file is produced. Choose Local, OpenAI or ElevenLabs to generate a downloadable file.
            </p>
          )}

          {settings.ttsProvider === "brewlm" && (
            <div className="mt-2">
              <BrewLmAiStatusRow />
              <p className="pb-1 text-[12px] leading-relaxed text-ink-3">
                Two natural voices for the Host and Co-Host, chosen for audio overviews. No API key
                needed; each overview uses part of your monthly BrewLM AI allowance.
              </p>
            </div>
          )}

          {settings.ttsProvider === "openai" && (
            <div className="mt-3.5 flex flex-col gap-3.5">
              <KeyRow
                label="OpenAI TTS API key"
                link="https://platform.openai.com/api-keys"
                value={settings.openaiTtsKey}
                placeholder="sk-proj-…"
                hint="Leave empty to reuse your OpenAI chat key."
                onChange={(v) => patch({ openaiTtsKey: v })}
              />
              <TtsModelPicker provider="openai" settings={settings} patch={patch} />
              <VoiceLibrary provider="openai" settings={settings} patch={patch} />
              <div data-setting="host-instructions">
                <label className="mb-1.5 block text-[12.5px] font-medium text-ink-2">
                  How should the hosts sound?
                </label>
                <textarea
                  value={settings.ttsInstructions}
                  onChange={(e) => patch({ ttsInstructions: e.target.value })}
                  placeholder="e.g. Warm and curious podcast hosts; the Host speaks slowly and clearly, the Co-Host is upbeat. Slight pause after questions."
                  rows={3}
                  className="w-full resize-none rounded-lg border border-edge bg-panel px-3 py-2 text-[12.5px] leading-relaxed outline-none placeholder:text-ink-3 focus:border-ink-3"
                />
                <p className="mt-1.5 text-[11.5px] text-ink-3">
                  Sent to OpenAI as voice instructions — tone, pacing, accent, emotion.
                </p>
              </div>
            </div>
          )}

          {settings.ttsProvider === "openrouter" && (
            <div className="mt-3.5 flex flex-col gap-3.5">
              <KeyRow
                label="OpenRouter TTS API key"
                link="https://openrouter.ai/keys"
                value={settings.openrouterTtsKey}
                placeholder="sk-or-v1-…"
                hint="Leave empty to reuse your OpenRouter chat key."
                onChange={(v) => patch({ openrouterTtsKey: v })}
              />
              <TtsModelPicker provider="openrouter" settings={settings} patch={patch} />
              <VoiceLibrary provider="openrouter" settings={settings} patch={patch} />
            </div>
          )}

          {settings.ttsProvider === "local" && (
            <div className="mt-3.5 flex flex-col gap-3.5">
              <div data-setting="local-voices-from">
                <label className="mb-1.5 block text-[12.5px] font-medium text-ink-2">Voices from</label>
                <div className="grid grid-cols-2 gap-1 rounded-lg border border-edge bg-canvas p-1">
                  {(
                    [
                      ["builtin", "Built-in voice"],
                      ["server", "Speech server"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      onClick={() => patch({ localTtsEngine: id })}
                      className={`rounded-md px-2 py-1.5 text-[12.5px] font-medium transition-colors ${
                        settings.localTtsEngine === id ? "bg-panel text-ink shadow-sm" : "text-ink-3 hover:text-ink-2"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {settings.localTtsEngine === "builtin" ? (
                <>
                  <BuiltinVoice settings={settings} />
                  <VoiceLibrary
                    key="v-builtin"
                    provider="local"
                    settings={settings}
                    patch={patch}
                    suggest={KOKORO_VOICES.map((v) => v.id)}
                  />
                </>
              ) : (
                <>
                  <LocalSpeechServer
                    key="local-speech"
                    settings={settings}
                    patch={patch}
                    onLoaded={(voices) => setLoaded((l) => ({ version: l.version + 1, voices }))}
                  />
                  <TtsModelPicker key={`m${loaded.version}`} provider="local" settings={settings} patch={patch} />
                  <VoiceLibrary
                    key={`v${loaded.version}`}
                    provider="local"
                    settings={settings}
                    patch={patch}
                    suggest={loaded.voices ?? undefined}
                  />
                </>
              )}
            </div>
          )}

          {settings.ttsProvider === "elevenlabs" && (
            <div className="mt-3.5 flex flex-col gap-3.5">
              <KeyRow
                label="ElevenLabs API key"
                link="https://elevenlabs.io/app/settings/api-keys"
                value={settings.elevenlabsKey}
                placeholder="sk_…"
                onChange={(v) => patch({ elevenlabsKey: v })}
              />
              <TtsModelPicker provider="elevenlabs" settings={settings} patch={patch} />
              <VoiceLibrary provider="elevenlabs" settings={settings} patch={patch} />
            </div>
          )}
        </div>
      </Card>

      {/* Hidden while Live is coming soon (the server's switch is off). */}
      {platform.kind === "desktop" && liveOpen && (
        <>
          <SectionTitle
            title="Live"
            desc="Studio → Live: a spoken, real-time conversation about your sources. It uses your OpenRouter API key (the chat key, else the OpenRouter voice key), whichever voice provider is picked above."
            setting="live-model"
          />
          <Card>
            <Row label="Real-time voice model" desc="Hears and speaks at the same time, so you can talk over it." setting="live-model">
              <SelectMenu
                label="Real-time voice model"
                value={settings.liveModel}
                options={LIVE_MODELS.map((m) => ({ id: m.id, label: `${m.label} · \$${m.perMinute.toFixed(2)}/min` }))}
                onChange={(liveModel) => patch({ liveModel })}
              />
            </Row>
            <Row label="Voice" setting="live-voice">
              <SelectMenu
                label="Live voice"
                value={settings.liveVoice}
                options={LIVE_VOICES.map((v) => ({ id: v, label: liveVoiceLabel(v) }))}
                onChange={(liveVoice) => patch({ liveVoice })}
              />
            </Row>
          </Card>
          <Footnote>
            Billed by OpenRouter for each minute the conversation is open; a session lasts up to 30 minutes.
            Nothing from a Live conversation is saved.
          </Footnote>
        </>
      )}
    </div>
  );
}
