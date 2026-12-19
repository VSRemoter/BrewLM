import { useEffect, useId, useRef, useState } from "react";
import {
  AI_TIERS,
  aiBlock,
  aiConfigNow,
  costLabel,
  costVsFast,
  FAKE_AI_USAGE,
  fetchAiUsage,
  loadAiConfig,
  TIER_DESCRIPTIONS,
  tierOf,
  type AiConfig,
  type AiUsage,
} from "../../lib/brewlmAi";
import { buyAiTopup, changePlan, getSyncStatus, onSyncStatus, type SyncStatus } from "../../lib/sync";
import type { Settings } from "../../lib/types";
import { Row } from "./controls";
import { goToSettingsSection, openSettingsAt, requestPlanPicker } from "../../lib/settingsNav";
import { confirmAction } from "../ConfirmDialog";

type Access = "off" | "signed-out" | "no-plan" | "ok";

/** Signed in, and on a plan that includes BrewLM AI? */
export function useAiAccess(): { status: SyncStatus; access: Access } {
  const [status, setStatus] = useState<SyncStatus>(getSyncStatus());
  useEffect(() => onSyncStatus(setStatus), []);
  const plan = status.account?.plan;
  // Dev preview (VITE_FAKE_AI_USAGE): act as a signed-in Pro subscriber.
  if (FAKE_AI_USAGE !== null)
    return { status: { ...status, account: { ...status.account, plan: "pro" } as SyncStatus["account"] }, access: "ok" };
  const access: Access =
    status.state === "off"
      ? "off"
      : status.state === "signed-out" || !status.account
        ? "signed-out"
        : plan === "pro" || plan === "max"
          ? "ok"
          : "no-plan";
  return { status, access };
}

/** Whether to show BrewLM AI and the AI Tall and AI Latte plans (the server's for-sale switch), kept current. */
export function useAiOffered(): boolean {
  const { status } = useAiAccess();
  const [forSale, setForSale] = useState(aiConfigNow().forSale === true);
  useEffect(() => {
    let live = true;
    void loadAiConfig().then((c) => live && setForSale(c.forSale === true));
    return () => {
      live = false;
    };
  }, []);
  // The account's answer once signed in, the public one otherwise.
  const account = status.account;
  if (FAKE_AI_USAGE !== null) return true;
  return account ? account.aiForSale === true || account.plan === "pro" || account.plan === "max" : forSale;
}

/**
 * Whether Studio Live can be opened: the server's switch, off until OpenRouter
 * approves realtime access. Off with no server too. Dev: VITE_LIVE=1 forces it on.
 */
export function useLiveOpen(): boolean {
  const [live, setLive] = useState(aiConfigNow().live === true);
  useEffect(() => {
    let alive = true;
    void loadAiConfig().then((c) => alive && setLive(c.live === true));
    return () => {
      alive = false;
    };
  }, []);
  return live || import.meta.env.VITE_LIVE === "1";
}

/**
 * This month's allowance, refetched when the window regains focus (e.g. back
 * from a top-up checkout) and whenever `refresh` changes (e.g. an answer ended).
 */
function useAiUsage(enabled: boolean, refresh?: unknown): AiUsage | null {
  const [usage, setUsage] = useState<AiUsage | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () => void fetchAiUsage().then((u) => live && u && setUsage(u));
    load();
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
    };
  }, [enabled, refresh]);
  return usage;
}

/** How many times Fast's cost a model's chats use, once OpenRouter's prices load. */
function useCostVsFast(models: string[]): Record<string, number> {
  const [out, setOut] = useState<Record<string, number>>({});
  const key = models.join(",");
  useEffect(() => {
    let live = true;
    void Promise.all(models.map(async (m) => [m, await costVsFast(m)] as const)).then((pairs) => {
      if (!live) return;
      setOut(Object.fromEntries(pairs.filter((p): p is readonly [string, number] => p[1] !== null)));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return out;
}

const resetsOn = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric" });

const smallButton =
  "rounded-lg border border-edge bg-panel px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-50";

function TopupButton({ onError, small }: { onError: (m: string) => void; small?: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      onClick={() => {
        setBusy(true);
        void buyAiTopup()
          .catch((e) => onError(e instanceof Error ? e.message : String(e)))
          .finally(() => setBusy(false));
      }}
      disabled={busy}
      className={`border border-edge bg-panel font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-50 ${
        small ? "rounded-md px-2 py-0.5 text-[11px]" : "rounded-lg px-2.5 py-1 text-[12px]"
      }`}
    >
      {busy ? "Opening…" : "Top up…"}
    </button>
  );
}

/**
 * Settings → AI Model (and Audio voices) with BrewLM AI picked: whether it's
 * ready, how much of this month is left (as a percent, never counts or
 * dollars), when it refills, and a top-up.
 */
export function BrewLmAiStatusRow() {
  const { status, access } = useAiAccess();
  const usage = useAiUsage(access === "ok");
  const [error, setError] = useState<string | null>(null);

  let desc: string;
  if (access === "off") desc = "This build has no BrewLM account server, so BrewLM AI isn't available. Pick another provider.";
  else if (access === "signed-out") desc = "Sign in under Settings → Sync to use it. It's included with the AI Tall and AI Latte plans.";
  else if (access === "no-plan")
    desc = `Included with the AI Tall and AI Latte plans; you're on ${status.account?.plan === "trial" ? "the free trial" : "a plan without it"}. Choose AI Tall or AI Latte in Settings → Sync, or pick another provider with your own key.`;
  else if (usage?.paused) desc = "BrewLM AI is paused for a little while. Try again later, or use your own API key meanwhile.";
  else if (!usage?.left) desc = `Included with your ${status.account?.plan === "max" ? "AI Latte" : "AI Tall"} plan. No API key needed.`;
  else {
    const left = 100 - Math.round(Math.min(1, Math.max(0, usage.usedFraction)) * 100);
    desc = usage.unlocksAt
      ? `${left}% of this week's AI left. New plans start with part of the month's AI in their first week; the rest unlocks ${resetsOn(usage.unlocksAt)}.`
      : `${left}% left ${usage.trial ? "in your trial" : "this month"}. Refills ${resetsOn(usage.resetsAt)}.${
          usage.topupAdds ? " A top-up adds more right away and lasts until you use it." : ""
        }`;
  }

  const used = usage && access === "ok" ? Math.round(usage.usedFraction * 100) : null;
  return (
    <>
      <Row setting="brewlm-ai" label="BrewLM AI" desc={desc} alignTop>
        <div className="w-40 pt-1 text-right">
          {used !== null ? (
            <>
              <div className="h-1.5 overflow-hidden rounded-full bg-canvas">
                <div className={`h-full rounded-full ${used >= 90 ? "bg-warn" : "bg-accent"}`} style={{ width: `${Math.max(2, used)}%` }} />
              </div>
              <div className="mt-1 text-[11.5px] text-ink-3">{used}% used</div>
              {!usage?.trial && (
                <div className="mt-2">
                  <TopupButton onError={setError} />
                </div>
              )}
            </>
          ) : access === "signed-out" ? (
            <button onClick={() => goToSettingsSection("sync")} className={smallButton}>
              Sign in…
            </button>
          ) : access === "no-plan" ? (
            <>
              <div className="text-[12px] font-medium text-warn">Needs AI Tall or AI Latte</div>
              <button
                onClick={() => {
                  requestPlanPicker("ai");
                  goToSettingsSection("sync");
                }}
                className={`mt-2 ${smallButton}`}
              >
                See plans…
              </button>
            </>
          ) : (
            <span className={`text-[12px] font-medium ${access === "ok" ? "text-ink-2" : "text-warn"}`}>
              {access === "ok" ? "Ready" : "Unavailable"}
            </span>
          )}
        </div>
      </Row>
      {error && <p className="pb-3 text-[12px] text-danger">{error}</p>}
    </>
  );
}

/** From this share of the allowance used, the cup turns amber; from the next, red. */
const CUP_WARN = 0.8;
const CUP_DANGER = 0.95;

/**
 * A coffee cup that fills from the bottom as the month's allowance is used:
 * empty at 0%, brimming at 100%. The outline and a faint inside stay visible
 * when it's empty, so it reads as a gauge. `tone` colours the coffee.
 */
function UsageCup({ fraction, tone }: { fraction: number; tone: string }) {
  // A clip id that's valid inside url(#…): React's ids carry colons or guillemets.
  const clip = `cup-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  // The inside of the cup, a little in from the outline.
  const inside = "M3 5.3 L3.8 11.5 Q3.9 12.2 4.5 12.2 L8.9 12.2 Q9.5 12.2 9.6 11.5 L10.4 5.3 Z";
  // A sliver shows as soon as anything is used, so 1% isn't an empty cup.
  const level = fraction > 0 ? Math.max(0.08, fraction) : 0;
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <path d={inside} />
        </clipPath>
      </defs>
      <path d={inside} className="text-ink-3" fill="currentColor" fillOpacity="0.15" />
      {/* The clip sits on the group: on the rect itself it would scale with the coffee. */}
      <g clipPath={`url(#${clip})`}>
        <rect
          x="2.5"
          y="5.3"
          width="8.5"
          height="6.9"
          fill="currentColor"
          className={`${tone} motion-safe:transition-transform motion-safe:duration-500`}
          style={{ transform: `scaleY(${level})`, transformOrigin: "bottom", transformBox: "fill-box" }}
        />
      </g>
      <g fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" className="text-ink-3">
        <path d="M2.2 4.5 L3.1 11.9 Q3.25 12.9 4.2 12.9 L9.2 12.9 Q10.15 12.9 10.3 11.9 L11.2 4.5 Z" />
        <path d="M10.95 6.6 H12 A1.8 1.8 0 0 1 12 10.2 H10.5" />
      </g>
    </svg>
  );
}

/**
 * The chat composer's usage cup: how much of this month's BrewLM AI a paying
 * AI Tall or AI Latte subscriber has used, at a glance. Clicking it shows what's left,
 * when it refills, and a top-up. Hidden for everyone else (signed out, no plan,
 * the free trial) and while BrewLM AI is paused. `busy` is whether an answer
 * is being written: the numbers are refetched when it ends.
 */
export function BrewLmUsageCup({ busy, onOpenSettings }: { busy: boolean; onOpenSettings: () => void }) {
  const { status, access } = useAiAccess();
  // Refetch once each answer ends (busy true → false), not while it streams.
  const [answered, setAnswered] = useState(0);
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) setAnswered((n) => n + 1);
    wasBusy.current = busy;
  }, [busy]);
  const usage = useAiUsage(access === "ok", answered);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  if (access !== "ok" || !usage || usage.trial || usage.paused) return null;

  const fraction = Math.min(1, Math.max(0, usage.usedFraction));
  const used = Math.round(fraction * 100);
  const left = 100 - used;
  const tone = fraction >= CUP_DANGER ? "text-danger" : fraction >= CUP_WARN ? "text-warn" : "text-accent";
  const bar = fraction >= CUP_DANGER ? "bg-danger" : fraction >= CUP_WARN ? "bg-warn" : "bg-accent";
  const plan = status.account?.plan === "max" ? "AI Latte" : "AI Tall";
  const ramp = !!usage.unlocksAt;
  const label = `BrewLM AI: ${left}% left${ramp ? " this week" : " this month"}`;

  return (
    <span ref={ref} className="relative inline-flex items-center align-middle">
      <span aria-hidden="true" className="mx-1">
        ·
      </span>
      <button
        onClick={() => setOpen((o) => !o)}
        className="-my-1 flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-hover"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
      >
        <UsageCup fraction={fraction} tone={tone} />
      </button>
      {open && (
        <span
          role="dialog"
          aria-label="BrewLM AI usage"
          className="absolute bottom-full left-1/2 z-30 mb-2 block w-56 -translate-x-1/2 rounded-lg border border-edge bg-panel px-3 py-2.5 text-left shadow-md"
        >
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-[12px] text-ink-2">
              <span className="font-semibold text-ink">{left}% left</span> {ramp ? "this week" : "this month"}
            </span>
            <button
              onClick={() => {
                setOpen(false);
                openSettingsAt("ai", "brewlm-ai");
                onOpenSettings();
              }}
              className="shrink-0 text-[10.5px] text-ink-3 underline-offset-2 transition-colors hover:text-ink-2 hover:underline"
              title={`${plan}: BrewLM AI usage and top-ups in Settings`}
            >
              Usage details
            </button>
          </span>
          <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-canvas">
            <span className={`block h-full rounded-full ${bar}`} style={{ width: `${Math.max(2, used)}%` }} />
          </span>
          {fraction >= CUP_WARN && usage.topupAdds && (
            <span className="mt-1.5 block text-[11px] leading-snug text-warn">Running low. A top-up lasts until you use it.</span>
          )}
          <span className="mt-2 flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-3">
              {ramp && usage.unlocksAt ? `Rest unlocks ${resetsOn(usage.unlocksAt)}` : `Refills ${resetsOn(usage.resetsAt)}`}
            </span>
            <TopupButton onError={setError} small />
          </span>
          {error && <span className="mt-1.5 block text-[11px] text-danger">{error}</span>}
        </span>
      )}
    </span>
  );
}

function useConfig(): AiConfig {
  const [config, setConfig] = useState<AiConfig>(aiConfigNow());
  useEffect(() => {
    let live = true;
    void loadAiConfig().then((c) => live && setConfig(c));
    return () => {
      live = false;
    };
  }, []);
  return config;
}

/** "Each chat uses about 20× as much of your allowance as one on Fast." */
function costWarning(ratio: number | undefined): string {
  if (!ratio || ratio < 1.5) return "";
  return ` Each chat uses ${costLabel(ratio).replace(/ Fast$/, "")} as much of your allowance as one on Fast.`;
}

/**
 * BrewLM AI's model choice: Fast, Smart or Best, each with how fast it uses
 * the allowance. Model names stay out of the way.
 */
export function BrewLmTierRow({ settings, patch }: { settings: Settings; patch: (p: Partial<Settings>) => void }) {
  const config = useConfig();
  const ratios = useCostVsFast(AI_TIERS.map((t) => config.tiers[t].model));
  const current = tierOf(settings.model);
  const desc = current
    ? TIER_DESCRIPTIONS[current] + costWarning(ratios[config.tiers[current].model])
    : TIER_DESCRIPTIONS[config.defaultTier];
  return (
    <Row setting="brewlm-ai-model" label="Model" desc={desc} alignTop>
      <div className="grid w-72 grid-cols-3 gap-1 rounded-lg border border-edge bg-canvas p-1">
        {AI_TIERS.map((t) => (
          <button
            key={t}
            onClick={() => patch({ model: config.tiers[t].model })}
            className={`rounded-md px-2 py-1.5 text-[12.5px] font-medium transition-colors ${
              current === t ? "bg-panel text-ink shadow-sm" : "text-ink-3 hover:text-ink-2"
            }`}
          >
            {config.tiers[t].label}
          </button>
        ))}
      </div>
    </Row>
  );
}

/**
 * Shown in place of an error when BrewLM AI refused a request: the month's
 * allowance is used up (top up, move to AI Latte, or use your own key), or the
 * account has no plan with AI. `null` for any other error.
 */
export function AiBlockedNotice({ message, onOpenSettings }: { message: string; onOpenSettings: () => void }) {
  const block = aiBlock(message);
  const { status } = useAiAccess();
  const usage = useAiUsage(block === "limit" || block === "ramp");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!block) return null;

  const plan = status.account?.plan;
  const interval = status.account?.interval ?? "year";
  const settingsAt = (id: "ai" | "sync") => {
    if (id === "sync" && block === "plan") requestPlanPicker("ai");
    openSettingsAt(id);
    onOpenSettings();
  };
  const upgrade = async () => {
    const ok = await confirmAction({
      title: "Move to AI Latte?",
      message: `AI Latte has a bigger monthly BrewLM AI allowance and 50 GB of storage. It starts now: your card is charged the difference for the rest of this ${interval === "month" ? "month" : "year"}.`,
      confirmLabel: "Move to AI Latte",
    });
    if (!ok) return;
    setBusy(true);
    setNote(null);
    try {
      await changePlan("max", interval);
      setNote("You're on AI Latte now. Your bigger allowance is ready in a few seconds — try again.");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const button = "rounded-lg border border-edge bg-panel px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-50";

  return (
    <div className="text-[12.5px] leading-relaxed text-ink">
      <div className="font-semibold">
        {block === "limit"
          ? "You've used this month's BrewLM AI"
          : block === "ramp"
            ? "You've used this week's BrewLM AI"
            : "BrewLM AI comes with AI Tall and AI Latte"}
      </div>
      <div className="mt-0.5 text-ink-2">
        {block === "ramp"
          ? `New plans start with part of the month's AI in their first week. The rest unlocks ${
              usage?.unlocksAt ? resetsOn(usage.unlocksAt) : "a week after your plan started"
            }. Until then, you can use your own API key.`
          : block === "limit"
          ? `It refills ${usage ? resetsOn(usage.resetsAt) : "at the start of next month"}. To keep going now, add a top-up${
              plan === "pro" ? ", move to AI Latte for a bigger allowance," : ""
            } or use your own API key.`
          : "Choose AI Tall or AI Latte in Settings → Sync for AI without an API key, or pick another provider with your own key."}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {block === "limit" ? (
          <>
            <TopupButton onError={setNote} />
            {plan === "pro" && (
              <button onClick={() => void upgrade()} disabled={busy} className={button}>
                {busy ? "Switching…" : "Move to AI Latte"}
              </button>
            )}
          </>
        ) : block === "plan" ? (
          <button onClick={() => settingsAt("sync")} className={button}>
            See plans
          </button>
        ) : null}
        <button onClick={() => settingsAt("ai")} className={button}>
          Use my own key
        </button>
      </div>
      {note && <div className="mt-1.5 text-[12px] text-ink-2">{note}</div>}
    </div>
  );
}
