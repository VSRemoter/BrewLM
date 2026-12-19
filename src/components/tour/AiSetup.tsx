import { ArrowUpRight, Check, ChevronRight, Globe, KeyRound, Laptop, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  checkKey,
  connectOpenRouter,
  keyProvider,
  needsCredit,
  OPENROUTER_CREDITS,
  type ConnectAttempt,
  type KeyProvider,
} from "../../lib/openRouterConnect";
import { activeKey, defaultModelFor, patchSettings, PROVIDER_LABELS } from "../../lib/settings";
import { openSettingsAt, requestPlanPicker } from "../../lib/settingsNav";
import { detectLocalServers, isEmbeddingModel, isSpeechModel, isTranscribeModel, type FoundServer } from "../../lib/local";
import type { Provider, Settings } from "../../lib/types";
import { platform } from "../../platform";
import { useAiAccess, useAiOffered } from "../settings/BrewLmAi";
import { GhostButton, inputClass, PrimaryButton, SelectMenu, Spinner } from "../ui";

const KEY_SETTING = { openrouter: "openrouterKey", openai: "openaiKey", anthropic: "anthropicKey" } as const;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Option({
  icon,
  title,
  badge,
  desc,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  badge?: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="lift group flex w-full items-center gap-3.5 rounded-xl border border-edge bg-panel px-4 py-3.5 text-left hover:border-ink-3"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/10 text-accent">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-ink">
          {title}
          {badge && <span className="rounded-full bg-accent px-2 py-0.5 text-[10.5px] font-semibold text-accent-ink">{badge}</span>}
        </span>
        <span className="mt-0.5 block text-[12.5px] leading-relaxed text-ink-2">{desc}</span>
      </span>
      <ChevronRight size={16} className="shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}

/** Back to the choices. */
function Back({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} className="text-[12.5px] font-medium text-ink-3 underline-offset-2 hover:text-ink hover:underline">
      Choose another way
    </button>
  );
}

function ConnectRouter({ onKey, onBack }: { onKey: (key: string) => Promise<void>; onBack: () => void }) {
  const [attempt, setAttempt] = useState<ConnectAttempt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  /** The attempt on screen; an older one's answer is ignored. */
  const live = useRef<ConnectAttempt | null>(null);

  const start = async (paste = false) => {
    live.current?.cancel();
    live.current = null;
    setAttempt(null);
    setError(null);
    setCode("");
    try {
      const a = await connectOpenRouter(paste);
      live.current = a;
      setAttempt(a);
      a.key
        .then((key) => (live.current === a ? onKey(key) : undefined))
        .catch((e) => live.current === a && setError(message(e)));
    } catch (e) {
      setError(message(e));
    }
  };
  useEffect(
    () => () => {
      live.current?.cancel();
      live.current = null;
    },
    []
  );

  const submitCode = async () => {
    if (!attempt || !code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onKey(await attempt.withCode(code));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {!attempt ? (
        <>
          <ol className="flex flex-col gap-2.5 text-[13.5px] leading-relaxed text-ink-2">
            {[
              "We open OpenRouter in your browser. Sign in, or make an account there.",
              "Press the button to allow BrewLM.",
              platform.oauth ? "Come back here. BrewLM finishes the rest." : "Copy the code it shows and paste it here.",
            ].map((t, i) => (
              <li key={t} className="flex gap-3">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-hover text-[11px] font-semibold text-ink">{i + 1}</span>
                {t}
              </li>
            ))}
          </ol>
          <div className="flex items-center gap-4">
            <PrimaryButton onClick={() => void start()}>
              Open OpenRouter <ArrowUpRight size={14} />
            </PrimaryButton>
            <Back onClick={onBack} />
          </div>
        </>
      ) : attempt.needsCode ? (
        <>
          <p className="text-[13.5px] leading-relaxed text-ink-2">
            Allow BrewLM on the OpenRouter page, then copy the code it shows and paste it here.
          </p>
          <div className="flex gap-2">
            <input
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void submitCode()}
              placeholder="Paste the code"
              aria-label="Code from OpenRouter"
              className={inputClass}
            />
            <PrimaryButton disabled={!code.trim() || busy} onClick={() => void submitCode()}>
              {busy ? "Connecting…" : "Connect"}
            </PrimaryButton>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <button onClick={() => void platform.openUrl(attempt.url)} className="text-[12.5px] font-medium text-link hover:underline">
              Open the page again
            </button>
            <Back onClick={onBack} />
          </div>
        </>
      ) : (
        <>
          <p className="flex items-center gap-2.5 text-[13.5px] text-ink" role="status">
            <Spinner size={14} /> Waiting for you in the browser…
          </p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <button onClick={() => void platform.openUrl(attempt.url)} className="text-[12.5px] font-medium text-link hover:underline">
              Open the page again
            </button>
            <button onClick={() => void start(true)} className="text-[12.5px] font-medium text-link hover:underline">
              Use a code instead
            </button>
            <Back onClick={onBack} />
          </div>
        </>
      )}
      {error && (
        <div className="rounded-lg border border-danger-edge bg-danger-bg px-3 py-2 text-[12.5px] leading-relaxed text-danger" role="alert">
          {error}
          {attempt && (
            <button onClick={() => void start(attempt.needsCode)} className="ml-2 font-semibold underline">
              Try again
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function PasteKey({ onKey, onBack }: { onKey: (p: KeyProvider, key: string) => Promise<void>; onBack: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const provider = keyProvider(key);

  const save = async () => {
    if (!provider || busy) return;
    setBusy(true);
    setError(null);
    try {
      // "unknown" (offline, an outage) is saved all the same: the first question will tell.
      if ((await checkKey(provider, key)) === "refused")
        setError(`${PROVIDER_LABELS[provider]} says this key isn't valid. Check that you copied all of it.`);
      else await onKey(provider, key.trim());
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13.5px] leading-relaxed text-ink-2">
        Paste a key from OpenRouter, OpenAI or Anthropic. BrewLM works out which one it is.
      </p>
      <div className="flex gap-2">
        <input
          autoFocus
          type="password"
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && void save()}
          placeholder="sk-…"
          aria-label="API key"
          className={`${inputClass} font-mono`}
        />
        <PrimaryButton disabled={!provider || busy} onClick={() => void save()}>
          {busy ? "Checking…" : "Save"}
        </PrimaryButton>
      </div>
      <p className={`text-[12px] leading-relaxed ${error ? "text-danger" : "text-ink-3"}`} role={error ? "alert" : undefined}>
        {error ??
          (provider
            ? `This is ${provider === "openrouter" ? "an OpenRouter" : `an ${PROVIDER_LABELS[provider]}`} key.`
            : key.trim().length >= 12
              ? "That doesn't look like a key from one of these three."
              : "It's kept on this device and only sent to the service it belongs to.")}
      </p>
      <div>
        <Back onClick={onBack} />
      </div>
    </div>
  );
}

/** Apps people know by name; other ports can be answered by unrelated programs. */
const KNOWN_APPS = ["Ollama", "LM Studio", "Jan", "GPT4All"];

/** AI apps answering on this computer, with the models that can chat. */
function UseLocal({ onUse, onBack }: { onUse: (baseUrl: string, model: string) => Promise<void>; onBack: () => void }) {
  const [found, setFound] = useState<FoundServer[] | null>(null);
  const [pick, setPick] = useState("");
  /** An app that's open but has no model to chat with. */
  const [empty, setEmpty] = useState("");
  const look = () => {
    setFound(null);
    void detectLocalServers().then((servers) => {
      const usable = servers
        .map((f) => ({ ...f, models: f.models.filter((m) => !isEmbeddingModel(m) && !isSpeechModel(m) && !isTranscribeModel(m)) }))
        .filter((f) => f.models.length > 0);
      setFound(usable);
      setEmpty(servers.find((f) => KNOWN_APPS.includes(f.label))?.label ?? "");
      setPick(usable[0] ? `${usable[0].baseUrl} ${usable[0].models[0]}` : "");
    });
  };
  useEffect(look, []);

  const choices = (found ?? []).flatMap((f) => f.models.map((m) => ({ id: `${f.baseUrl} ${m}`, label: `${m} · ${f.label}` })));
  return (
    <div className="flex flex-col gap-4">
      {found === null ? (
        <p className="flex items-center gap-2.5 text-[13.5px] text-ink" role="status">
          <Spinner size={14} /> Looking for an AI app on this computer…
        </p>
      ) : choices.length ? (
        <>
          <p className="text-[13.5px] leading-relaxed text-ink-2">Found one. Pick the model BrewLM should use.</p>
          <div className="rounded-lg border border-edge bg-panel">
            <SelectMenu value={pick} options={choices} onChange={setPick} label="Model" />
          </div>
          <div className="flex items-center gap-4">
            <PrimaryButton
              onClick={() => {
                const at = pick.indexOf(" ");
                void onUse(pick.slice(0, at), pick.slice(at + 1));
              }}
            >
              Use this model
            </PrimaryButton>
            <Back onClick={onBack} />
          </div>
        </>
      ) : empty ? (
        <>
          <p className="text-[13.5px] leading-relaxed text-ink-2">
            <span className="font-semibold text-ink">{empty} is open, but it has no model to chat with.</span> Download one in {empty}, then look
            again.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <PrimaryButton onClick={look}>Look again</PrimaryButton>
            <Back onClick={onBack} />
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-3 text-[13.5px] leading-relaxed text-ink-2">
            <p className="font-semibold text-ink">No AI app is open on this computer</p>
            <p>
              <span className="font-medium text-ink">Already have one?</span> Open Ollama, LM Studio, Jan or a similar app, then look again. Some, like
              LM Studio, also need their local server turned on.
            </p>
            <p>
              <span className="font-medium text-ink">New to this?</span> Get Ollama, which is free. Open it, download a model, then look again.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <PrimaryButton onClick={look}>Look again</PrimaryButton>
            <GhostButton onClick={() => void platform.openUrl("https://ollama.com/download")}>
              Get Ollama <ArrowUpRight size={13} />
            </GhostButton>
            <Back onClick={onBack} />
          </div>
        </>
      )}
    </div>
  );
}

/**
 * "Turn on the AI", in plain words: BrewLM AI when it's on sale, a browser
 * sign-in to OpenRouter, a pasted key, or a model on this computer. Used by
 * the tour and, as a dialog, wherever someone without AI needs it.
 */
export default function AiSetup({
  settings,
  onSettingsChanged,
  onOpenSettings,
  intro,
}: {
  settings: Settings;
  onSettingsChanged: () => Promise<void>;
  /** Opens Settings over this (AiSetup stays underneath and catches up when it closes). */
  onOpenSettings: () => void;
  /** Shown above the choices only: each way in has its own explanation. */
  intro?: string;
}) {
  const offered = useAiOffered();
  const { access } = useAiAccess();
  const on = !!activeKey(settings) && (settings.provider !== "brewlm" || access === "ok");
  const [mode, setMode] = useState<"choose" | "openrouter" | "key" | "local">("choose");
  const [changing, setChanging] = useState(false);
  const [credit, setCredit] = useState(false);
  /** They chose BrewLM AI and went to sign in or pick a plan: switch to it once that's done. */
  const wantsBrewlm = useRef(false);

  const switched = async () => {
    await onSettingsChanged();
    setMode("choose");
    setChanging(false);
    setCredit(false);
  };

  const use = async (provider: Provider, key?: string) => {
    await patchSettings({
      provider,
      // Keep the model already picked for this provider (e.g. a BrewLM AI tier that
      // arrived by Sync from another device); a new provider starts on its default.
      model: settings.provider === provider && settings.model ? settings.model : defaultModelFor(provider),
      ...(key && provider in KEY_SETTING ? { [KEY_SETTING[provider as KeyProvider]]: key } : {}),
    });
    await switched();
    setCredit(provider === "openrouter" && !!key && (await needsCredit(key)) === true);
  };

  useEffect(() => {
    if (wantsBrewlm.current && access === "ok") {
      wantsBrewlm.current = false;
      void use("brewlm");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [access]);

  if (on && !changing)
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3 rounded-xl border border-ok-edge bg-ok-bg px-4 py-3.5" role="status">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ok text-panel">
            <Check size={16} strokeWidth={2.6} />
          </span>
          <span className="min-w-0 flex-1 text-[13.5px] text-ink">
            <span className="block font-semibold">The AI is on</span>
            <span className="text-ink-2">
              Using {settings.provider === "local" ? "a model on this computer" : PROVIDER_LABELS[settings.provider]}.
            </span>
          </span>
          <button onClick={() => setChanging(true)} className="shrink-0 text-[12.5px] font-medium text-ink-2 hover:underline">
            Change
          </button>
        </div>
        {credit && settings.provider === "openrouter" && (
          <div className="rounded-xl border border-warn-edge bg-warn-bg px-4 py-3 text-[13px] leading-relaxed text-ink">
            <p className="font-semibold">One last thing: add some credit</p>
            <p className="mt-0.5 text-ink-2">
              OpenRouter works like a prepaid card. Your account has no credit yet, so add a few dollars before your first question.
            </p>
            <div className="mt-2.5">
              <GhostButton onClick={() => void platform.openUrl(OPENROUTER_CREDITS)}>
                Add credit <ArrowUpRight size={13} />
              </GhostButton>
            </div>
          </div>
        )}
      </div>
    );

  if (mode === "openrouter") return <ConnectRouter onKey={(key) => use("openrouter", key)} onBack={() => setMode("choose")} />;
  if (mode === "local")
    return (
      <UseLocal
        onUse={async (localBaseUrl, model) => {
          await patchSettings({ provider: "local", localBaseUrl, model });
          await switched();
        }}
        onBack={() => setMode("choose")}
      />
    );
  if (mode === "key") return <PasteKey onKey={use} onBack={() => setMode("choose")} />;

  return (
    <div className="flex flex-col gap-2.5">
      {intro && <p className="-mt-1 mb-1.5 text-[13px] leading-relaxed text-ink-2">{intro}</p>}
      {offered && (
        <Option
          icon={<Sparkles size={17} />}
          title="BrewLM AI"
          badge="Easiest"
          desc={
            access === "ok"
              ? "Included with your plan. Nothing else to set up."
              : access === "no-plan"
                ? "Comes with the AI Tall and AI Latte plans. Choose one and it works, with nothing else to set up."
                : "Comes with the AI Tall and AI Latte plans. Sign in to choose one, or to use the plan you already have."
          }
          onClick={() => {
            if (access === "ok") return void use("brewlm");
            wantsBrewlm.current = true;
            // Signing in with a plan bought on another device: no picker, it just turns on.
            requestPlanPicker("ai");
            openSettingsAt("sync");
            onOpenSettings();
          }}
        />
      )}
      <Option
        icon={<Globe size={17} />}
        title="OpenRouter"
        badge={offered ? undefined : "Recommended"}
        desc="Sign in with your browser and pay only for what you use. Most questions cost less than a cent."
        onClick={() => setMode("openrouter")}
      />
      <Option
        icon={<KeyRound size={17} />}
        title="I already have an API key"
        desc="From OpenRouter, OpenAI or Anthropic."
        onClick={() => setMode("key")}
      />
      {platform.kind === "desktop" && (
        <Option
          icon={<Laptop size={17} />}
          title="Run it on this computer"
          desc="Free and fully private. Takes some setup and a fast computer."
          onClick={() => setMode("local")}
        />
      )}
      {on && (
        <button onClick={() => setChanging(false)} className="mt-1 self-start text-[12.5px] font-medium text-ink-3 hover:text-ink hover:underline">
          Keep {PROVIDER_LABELS[settings.provider]}
        </button>
      )}
    </div>
  );
}
