/**
 * Settings → Sync: sign in, plan and storage, then create, unlock and manage
 * the end-to-end encrypted vault (src/lib/sync.ts). Shown only when this build
 * has a sync server configured.
 */
import { Check, Copy, KeyRound } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState, type FormEvent } from "react";
import {
  type AccountInfo,
  cancelDeviceLink,
  cancelSignIn,
  changeSyncPassword,
  type DeviceLink,
  deviceLinkPending,
  getSyncStatus,
  linkThisDevice,
  MIN_PASSWORD,
  newSyncRecoveryKey,
  onSyncStatus,
  openBillingPortal,
  refreshAccount,
  openCheckout,
  cancelPlan,
  changePlan,
  type PaidPlan,
  recoverSync,
  requestRefund,
  setSyncApiKeys,
  setUpSync,
  signOutOfSync,
  type SignIn,
  startDeviceLink,
  startSignIn,
  type SyncStatus,
  unlockSync,
  waitForSignIn,
} from "../../lib/sync";
import { formatTime } from "../../lib/source";
import { newNotebooksLocal, setNewNotebooksLocal } from "../../lib/localOnly";
import { REFUND_WHY_MAX } from "../../lib/textLimits";
import { FormField, GhostButton, Modal, PrimaryButton, textareaClass } from "../ui";
import { Card, Footnote, Row, SectionTitle, Toggle } from "./controls";
import { platform } from "../../platform";
import { confirmAction } from "../ConfirmDialog";
import { BrewLmAiStatusRow } from "./BrewLmAi";
import { scannedLink, setScannedLink, takePlanPicker } from "../../lib/settingsNav";
import { formatLinkCode, parseLink } from "../../lib/vaultCrypto";
import SyncFitDialog from "../SyncFitDialog";
import SignOutDialog from "./SignOutDialog";

/** What to call the device this runs on ("this computer" / "this device"). */
const HERE = platform.kind === "desktop" ? "computer" : "device";

const inputClass =
  "w-full rounded-lg border border-edge bg-panel px-3 py-2 text-[12.5px] outline-none placeholder:text-ink-3 focus:border-ink-3";

export function useSyncStatus(): SyncStatus {
  const [s, setS] = useState(getSyncStatus);
  useEffect(() => onSyncStatus(setS), []);
  return s;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** New password + confirmation, checked before `onSubmit` runs. */
function PasswordFields({
  value,
  confirm,
  onChange,
  onConfirm,
  label = "Sync password",
}: {
  value: string;
  confirm: string;
  onChange: (v: string) => void;
  onConfirm: (v: string) => void;
  label?: string;
}) {
  return (
    <div className="flex w-72 flex-col gap-2">
      <input
        type="password"
        autoComplete="new-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={`${label} (${MIN_PASSWORD}+ characters)`}
        className={inputClass}
      />
      <input
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => onConfirm(e.target.value)}
        placeholder="Type it again"
        className={inputClass}
      />
    </div>
  );
}

function checkNewPassword(pw: string, confirm: string): string | null {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw !== confirm) return "The two passwords don't match.";
  return null;
}

/** Shows a recovery key once, and won't close until the user says they saved it. */
function RecoveryKeyModal({ recoveryKey, onDone }: { recoveryKey: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  return (
    <Modal title="Save your recovery key" onClose={() => saved && onDone()}>
      <div className="flex flex-col gap-4">
        <p className="text-[13px] leading-relaxed text-ink-2">
          If you forget your sync password, this key is the only way back into your synced library. BrewLM can't
          recover it for you. Write it down or keep it in a password manager.
        </p>
        <div className="flex items-center gap-2 rounded-xl border border-edge bg-canvas px-3 py-3">
          <KeyRound size={15} className="shrink-0 text-ink-3" />
          <code className="min-w-0 flex-1 select-all break-all font-mono text-[13px] tracking-wide text-ink">
            {recoveryKey}
          </code>
          <button
            type="button"
            onClick={() => void navigator.clipboard.writeText(recoveryKey).then(() => setCopied(true))}
            className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-2 hover:bg-hover-soft"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-ink">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          I've saved my recovery key somewhere safe
        </label>
        <div className="flex justify-end">
          <PrimaryButton onClick={onDone} disabled={!saved}>
            Done
          </PrimaryButton>
        </div>
      </div>
    </Modal>
  );
}

/**
 * A one-time code for a new device: QR to scan (phones) or text to type. It
 * works once, for 10 minutes; closing this cancels it unless it was used.
 */
function AddDeviceModal({ onClose }: { onClose: () => void }) {
  const [link, setLink] = useState<DeviceLink | null>(null);
  const [state, setState] = useState<"waiting" | "linked" | "expired">("waiting");
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let made: DeviceLink | null = null;
    let done = false;
    let closed = false;
    startDeviceLink()
      .then((l) => {
        if (closed) return void cancelDeviceLink(l.id); // closed before it arrived
        made = l;
        setLink(l);
      })
      .catch((e) => setError(message(e)));
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => {
      if (!made || done) return;
      const l = made;
      void deviceLinkPending(l.id)
        .then((pending) => {
          if (pending || done) return;
          done = true;
          setState(Date.now() >= l.expiresAt ? "expired" : "linked");
        })
        .catch(() => {});
    }, 2000);
    return () => {
      closed = true;
      clearInterval(tick);
      clearInterval(poll);
      if (made && !done) void cancelDeviceLink(made.id);
    };
  }, []);

  const left = link ? Math.max(0, link.expiresAt - now) : 0;
  const expired = state === "expired" || (link !== null && left === 0 && state === "waiting");
  const clock = `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}`;

  return (
    <Modal title="Add a device" onClose={onClose}>
      <div className="flex flex-col items-center gap-4">
        {error ? (
          <p className="text-[13px] text-danger">{error}</p>
        ) : !link ? (
          <span className="my-10 inline-block h-5 w-5 animate-spin rounded-full border-2 border-ink-3 border-t-transparent" />
        ) : state === "linked" ? (
          <div className="flex flex-col items-center gap-2 py-6">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-accent text-accent-ink">
              <Check size={20} strokeWidth={2.5} />
            </span>
            <p className="text-[14px] font-medium text-ink">Device linked</p>
            <p className="text-[12.5px] text-ink-3">It's downloading your library now.</p>
          </div>
        ) : expired ? (
          <p className="py-6 text-[13px] text-ink-2">This code expired. Close this and make a new one.</p>
        ) : (
          <>
            <p className="text-center text-[13px] leading-relaxed text-ink-2">
              On a phone or tablet, point the camera at this: BrewLM opens in its browser, and you sign in with the same
              email. On a computer, sign in under Settings → Sync, choose “Use a code from your other device” and enter
              the code below. It works once, for the next {clock}.
            </p>
            <div className="rounded-xl bg-white p-3">
              <QRCodeSVG value={link.uri} size={180} />
            </div>
            <div className="flex w-full items-center gap-2 rounded-xl border border-edge bg-canvas px-3 py-2.5">
              <code className="min-w-0 flex-1 select-all break-all font-mono text-[12px] tracking-wide text-ink">
                {link.code}
              </code>
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(link.code).then(() => setCopied(true))}
                className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-2 hover:bg-hover-soft"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <p className="text-center text-[11.5px] leading-relaxed text-ink-3">
              Anyone with this code can join your library, so only show it to your own devices.
            </p>
          </>
        )}
        <div className="flex w-full justify-end">
          <GhostButton onClick={onClose}>{state === "linked" ? "Done" : "Cancel"}</GhostButton>
        </div>
      </div>
    </Modal>
  );
}

/* --------------------------------- account -------------------------------- */

function SignInCard() {
  const [email, setEmail] = useState("");
  const [attempt, setAttempt] = useState<SignIn | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => cancelSignIn(), []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const a = await startSignIn(email);
      setAttempt(a);
      if (!(await waitForSignIn(a))) {
        setAttempt(null);
        setError("That sign-in link expired. Send a new one.");
      }
    } catch (err) {
      setAttempt(null);
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form onSubmit={submit}>
        <Card>
          {attempt ? (
            <Row
              setting="sync-signin"
              label="Check your email"
              desc={`We sent a sign-in link to ${email}. Open it, check the page shows this code, and press “Yes, sign in”. Not there after a minute? Look in your spam folder.`}
              alignTop
            >
              <div className="flex w-72 flex-col items-end gap-2">
                <span className="font-mono text-[26px] font-bold tracking-[0.3em] text-ink">{attempt.code}</span>
                <span className="flex items-center gap-2 text-[12px] text-ink-3">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-ink-3 border-t-transparent" />
                  Waiting for you to confirm…
                </span>
                <button
                  type="button"
                  onClick={() => {
                    cancelSignIn();
                    setAttempt(null);
                  }}
                  className="text-[12px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
                >
                  Use a different email
                </button>
              </div>
            </Row>
          ) : (
            <>
              <Row
                setting="sync-signin"
                label="Sign in or sign up"
                desc={
                  scannedLink()
                    ? "To link this device, sign in with the same email as on your other one. We'll email you a link, so there's no account password."
                    : "Already use BrewLM on another device? Use the same email to bring your library and plan here. New? Sync is free for 14 days, no card needed. We'll email you a link, so there's no account password."
                }
                alignTop
              >
                <div className="w-72">
                  <input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className={inputClass}
                  />
                </div>
              </Row>
              <Row label="" alignTop>
                <PrimaryButton type="submit" disabled={busy || !email.includes("@")}>
                  {busy ? "Sending…" : "Email me a sign-in link"}
                </PrimaryButton>
              </Row>
            </>
          )}
        </Card>
      </form>
      {error && <Footnote>{error}</Footnote>}
    </>
  );
}

const PLAN_LABEL: Record<AccountInfo["plan"], string> = {
  trial: "Free trial",
  sync: "Sync",
  plus: "Sync Latte",
  pro: "AI Tall",
  max: "AI Latte",
  none: "No plan",
};

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const longDay = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });

function planLine(a: AccountInfo): string {
  if (a.plan === "trial") {
    const days = Math.max(0, Math.ceil((a.trialEndsAt - Date.now()) / 86_400_000));
    return `Free trial · ${days} day${days === 1 ? "" : "s"} left`;
  }
  if (a.plan === "none") return "Your free trial has ended";
  const end = a.periodEnd ? ` · ${a.cancelAtPeriodEnd ? "ends" : "renews"} ${day(a.periodEnd)}` : "";
  return `${PLAN_LABEL[a.plan]}${end}`;
}

/** Plans as sold (Polar's checkout shows the final price, with any tax), cheapest first. */
const PLANS: { id: PaidPlan; name: string; storage: string; ai: boolean; month: string; year: string }[] = [
  { id: "sync", name: "Sync", storage: "10 GB", ai: false, month: "$4 / month", year: "$40 / year ($3.33 / month)" },
  { id: "plus", name: "Sync Latte", storage: "50 GB", ai: false, month: "$8 / month", year: "$80 / year ($6.67 / month)" },
  { id: "pro", name: "AI Tall", storage: "10 GB", ai: true, month: "$8 / month", year: "$80 / year ($6.67 / month)" },
  { id: "max", name: "AI Latte", storage: "50 GB", ai: true, month: "$13 / month", year: "$130 / year ($10.83 / month)" },
];
const RANK: Record<PaidPlan, number> = { sync: 1, plus: 2, pro: 3, max: 4 };

function PlanModal({ account, onClose }: { account: AccountInfo; onClose: () => void }) {
  const current = account.plan === "sync" || account.plan === "plus" || account.plan === "pro" || account.plan === "max" ? account.plan : null;
  const [interval, setBilling] = useState<"year" | "month">(account.interval ?? "year");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // AI Tall and AI Latte are listed once the server's for-sale switch offers them to this account.
  const aiOffered = account.aiForSale === true || account.plan === "pro" || account.plan === "max";
  const plans = PLANS.filter((p) => !p.ai || aiOffered);
  const choose = async (plan: PaidPlan) => {
    setError(null);
    // Already paying: switch the subscription instead of starting a second one.
    if (current) {
      const p = PLANS.find((x) => x.id === plan)!;
      const up = RANK[plan] > RANK[current] || (RANK[plan] === RANK[current] && interval === "year");
      const ok = await confirmAction({
        title: `Switch to ${p.name}?`,
        message: up
          ? `${p.name} starts now. Your card is charged the difference for the rest of your current ${account.interval === "month" ? "month" : "billing period"}, then ${interval === "year" ? p.year.split(" (")[0] : p.month}.`
          : `${p.name} starts when your current period ends${account.periodEnd ? ` on ${day(account.periodEnd)}` : ""}; you keep everything you have until then.${
              PLANS.find((x) => x.id === current)!.ai && !p.ai ? " BrewLM AI ends with it." : ""
            }${current === "max" || current === "plus" ? (p.storage === "10 GB" ? " Storage goes down to 10 GB, so keep your library under that." : "") : ""}`,
        confirmLabel: `Switch to ${p.name}`,
      });
      if (!ok) return;
    }
    setBusy(plan);
    try {
      if (current) {
        const when = await changePlan(plan, interval);
        setDone(when === "now" ? "Done — your new plan is active." : "Done — your new plan starts at renewal.");
      } else {
        await openCheckout(plan, interval);
        onClose();
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Modal title={current ? "Change plan" : "Choose a plan"} onClose={onClose}>
      <div className="flex flex-col gap-3">
        <div className="flex gap-1 self-start rounded-full border border-edge p-0.5 text-[12.5px]">
          {(["year", "month"] as const).map((i) => (
            <button
              key={i}
              type="button"
              onClick={() => setBilling(i)}
              className={`rounded-full px-3 py-1 ${interval === i ? "bg-hover font-medium text-ink" : "text-ink-3"}`}
            >
              {i === "year" ? "Yearly — 2 months free" : "Monthly"}
            </button>
          ))}
        </div>
        {plans.map((p) => {
          const isCurrent = current === p.id && (account.interval ?? interval) === interval;
          return (
            <div key={p.id} className="flex items-center justify-between gap-4 rounded-xl border border-edge px-4 py-3">
              <div>
                <div className="text-[14px] font-semibold text-ink">
                  {p.name}
                  {p.ai && <span className="ml-2 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-2">BrewLM AI included</span>}
                </div>
                <div className="text-[12.5px] text-ink-3">
                  {p.storage} · {interval === "year" ? p.year : p.month}
                </div>
              </div>
              {isCurrent ? (
                <span className="text-[12.5px] font-medium text-ink-3">Current plan</span>
              ) : (
                <PrimaryButton onClick={() => void choose(p.id)} disabled={busy !== null || done !== null}>
                  {busy === p.id ? (current ? "Switching…" : "Opening…") : current ? "Switch" : "Choose"}
                </PrimaryButton>
              )}
            </div>
          );
        })}
        {aiOffered && (
          <p className="text-[11.5px] leading-relaxed text-ink-3">
            BrewLM AI means AI that works without an API key: chat, Studio, audio overviews, research and
            transcription, with a monthly allowance that refills on your billing day (AI Latte's is 1.75× AI Tall's) and
            top-ups if you need more.
          </p>
        )}
        {done && <p className="text-[12.5px] font-medium text-ink">{done}</p>}
        <p className="text-[11.5px] leading-relaxed text-ink-3">
          Checkout opens in your browser (payments by Polar, our reseller, who handles tax). Your plan updates here
          within a minute of paying.
        </p>
        {error && <p className="text-[12px] text-danger">{error}</p>}
      </div>
    </Modal>
  );
}

/** One way to leave, in LeaveModal: what it does, and the button that does it. */
function LeaveChoice({ title, text, button, onClick, disabled }: { title: string; text: string; button: string; onClick: () => void; disabled: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl border border-edge px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold text-ink">{title}</div>
        <div className="text-[12.5px] leading-relaxed text-ink-3">{text}</div>
      </div>
      <div className="shrink-0">
        <GhostButton onClick={onClick} disabled={disabled}>
          {button}
        </GhostButton>
      </div>
    </div>
  );
}

/** Leaving the plan: cancel at the period's end, or ask for a refund (the link our terms point to). */
function LeaveModal({ account, onClose }: { account: AccountInfo; onClose: () => void }) {
  const [busy, setBusy] = useState<"cancel" | "refund" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"cancelled" | "refunded" | "asked" | null>(null);
  /** The "Request a refund" link was clicked. */
  const [wantsRefund, setWantsRefund] = useState(false);
  const [why, setWhy] = useState("");
  // As it was when this opened: the account changes under it once a choice goes through.
  const [{ name, ai, ends, refund, cancelled }] = useState(() => ({
    name: PLAN_LABEL[account.plan],
    ai: account.plan === "pro" || account.plan === "max",
    ends: account.periodEnd ? longDay(account.periodEnd) : "the end of the period you paid for",
    refund: account.refund?.kind,
    cancelled: account.cancelAtPeriodEnd,
  }));

  const run = async (what: "cancel" | "refund", go: () => Promise<"cancelled" | "refunded" | "asked">) => {
    setBusy(what);
    setError(null);
    try {
      setDone(await go());
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };
  const cancel = () => void run("cancel", () => cancelPlan().then(() => "cancelled" as const));
  const askRefund = () => void run("refund", () => requestRefund(why));

  if (done)
    return (
      <Modal
        title={done === "cancelled" ? `${name} is cancelled` : done === "refunded" ? "Your refund is on its way" : "Request sent"}
        onClose={onClose}
        footer={<GhostButton onClick={onClose}>Done</GhostButton>}
      >
        <p className="text-[13px] leading-relaxed text-ink-2">
          {done === "cancelled"
            ? `You keep ${name} until ${ends}, and you won't be charged again.`
            : done === "refunded"
              ? "Your plan has ended and you won't be charged again. The money usually reaches your card within 10 days. We've emailed you a confirmation."
              : `We'll look at your last payment and reply to ${account.email}. Your plan carries on as it is until then.`}
        </p>
      </Modal>
    );

  return (
    <Modal
      title={wantsRefund || cancelled ? "Request a refund" : `Cancel ${name}?`}
      onClose={onClose}
      footer={
        <GhostButton onClick={onClose} disabled={busy !== null}>
          {wantsRefund || cancelled ? "Close" : "Keep plan"}
        </GhostButton>
      }
    >
      <div className="flex flex-col gap-3">
        {!cancelled && !wantsRefund && (
          <LeaveChoice
            title="Cancel at the end"
            text={`Keep ${name}${ai ? " and BrewLM AI" : ""} until ${ends}. You won't be charged again.`}
            button={busy === "cancel" ? "Cancelling…" : "Cancel plan"}
            onClick={cancel}
            disabled={busy !== null}
          />
        )}
        {(wantsRefund || cancelled) && (refund === "full" || refund === "ask") && (
          <FormField label="What went wrong?" note="Optional">
            <textarea
              value={why}
              onChange={(e) => setWhy(e.target.value)}
              maxLength={REFUND_WHY_MAX}
              rows={2}
              disabled={busy !== null}
              placeholder="We read every answer, and it helps us fix things."
              aria-label="What went wrong? (optional)"
              className={textareaClass}
            />
          </FormField>
        )}
        {(wantsRefund || cancelled) && (refund === "full" || refund === "ask") && (
          <LeaveChoice
            title={refund === "full" ? `Refund and end ${name}` : "Send us a request"}
            text={
              refund === "full"
                ? `Refunds your first payment, once per customer. ${name}${ai ? " and BrewLM AI stop" : " stops"} right away.`
                : `We'll look at your last payment and reply to ${account.email}. Your plan carries on until then.`
            }
            button={busy === "refund" ? "Sending…" : refund === "full" ? "Refund and end" : "Send request"}
            onClick={askRefund}
            disabled={busy !== null}
          />
        )}
        {error && <p className="text-[12px] text-danger">{error}</p>}
        <p className="text-[12px] leading-relaxed text-ink-3">
          Your notebooks stay on this {HERE} either way.
          {!cancelled && !wantsRefund && (refund === "full" || refund === "ask") && (
            <>
              {" "}
              <button
                type="button"
                onClick={() => setWantsRefund(true)}
                disabled={busy !== null}
                className="underline underline-offset-2 hover:text-ink disabled:opacity-40"
              >
                Request a refund
              </button>
            </>
          )}
        </p>
      </div>
    </Modal>
  );
}

/** Cancelling, in plain sight: leaving must never be harder than calling the bank. */
function LeaveRow({ account, onError, onLeave }: { account: AccountInfo; onError: (e: string | null) => void; onLeave: () => void }) {
  const [busy, setBusy] = useState(false);
  const name = PLAN_LABEL[account.plan];
  const refund = account.refund;
  const ends = account.periodEnd ? longDay(account.periodEnd) : null;

  const keep = async () => {
    setBusy(true);
    onError(null);
    try {
      await cancelPlan(true);
    } catch (e) {
      onError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const about = account.cancelAtPeriodEnd
    ? `${name} ends${ends ? ` on ${ends}` : " soon"}. You won't be charged again.`
    : `Cancel any time and keep ${name} until ${ends ?? "the end of the period"}.`;
  const money = refund?.kind === "asked" ? " We have your refund request and will reply by email." : "";
  return (
    <Row setting="sync-cancel" label="Cancel plan" desc={about + money}>
      <div className="flex items-center gap-3">
        {account.cancelAtPeriodEnd ? (
          <>
            {/* Already leaving, so the refund has no other way in. */}
            {(refund?.kind === "full" || refund?.kind === "ask") && (
              <button
                type="button"
                disabled={busy}
                onClick={onLeave}
                className="text-[12px] text-ink-3 underline underline-offset-2 hover:text-ink disabled:opacity-40"
              >
                Request a refund
              </button>
            )}
            <GhostButton disabled={busy} onClick={() => void keep()}>
              {busy ? "Saving…" : "Keep my plan"}
            </GhostButton>
          </>
        ) : (
          <GhostButton onClick={onLeave}>Cancel plan…</GhostButton>
        )}
      </div>
    </Row>
  );
}

function AccountCard({ account }: { account: AccountInfo }) {
  // Opens straight away when a "See plans" button sent us here, unless it was
  // to get BrewLM AI and this account already has it.
  const [choosing, setChoosing] = useState(() => takePlanPicker(account.plan === "pro" || account.plan === "max"));
  const [leaving, setLeaving] = useState(false);
  const [fitting, setFitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const used = Math.min(1, account.usedBytes / Math.max(1, account.limitBytes));
  const paid = account.plan === "sync" || account.plan === "plus" || account.plan === "pro" || account.plan === "max";
  return (
    <>
      <Card>
        <Row setting="sync-account" label={account.email} desc={planLine(account)}>
          {paid ? (
            <div className="flex gap-1.5">
              <GhostButton onClick={() => setChoosing(true)}>Change plan…</GhostButton>
              <GhostButton onClick={() => void openBillingPortal().catch((e) => setError(message(e)))}>
                Manage billing…
              </GhostButton>
            </div>
          ) : (
            <PrimaryButton onClick={() => setChoosing(true)}>Choose a plan…</PrimaryButton>
          )}
        </Row>
        {(account.plan === "pro" || account.plan === "max") && <BrewLmAiStatusRow />}
        {paid && account.refund !== undefined && <LeaveRow account={account} onError={setError} onLeave={() => setLeaving(true)} />}
        {/* Without a plan the server still reports a limit, but nothing can be uploaded,
            so "of 10 GB" would read as space you can still fill. */}
        <Row
          setting="sync-storage"
          label="Storage"
          desc={
            account.canSync
              ? `${formatBytes(account.usedBytes)} of ${formatBytes(account.limitBytes)} used`
              : `${formatBytes(account.usedBytes)} stored · uploads paused`
          }
        >
          {account.canSync ? (
            <div className="h-2 w-44 overflow-hidden rounded-full bg-edge">
              <div
                className={`h-full rounded-full ${used > 0.9 ? "bg-danger" : "bg-accent"}`}
                style={{ width: `${Math.max(2, used * 100)}%` }}
              />
            </div>
          ) : null}
        </Row>
        {account.canSync && platform.kind === "desktop" && (
          <Row
            setting="sync-what"
            label="What syncs"
            desc="Notes and text sync for every notebook. Choose which notebooks' files sync too."
          >
            <GhostButton onClick={() => setFitting(true)}>Choose…</GhostButton>
          </Row>
        )}
      </Card>
      {!account.canSync && (
        <Footnote>
          Sync is paused: this {HERE} still downloads changes from your other devices, but won't upload until you
          choose a plan.
        </Footnote>
      )}
      {error && <Footnote>{error}</Footnote>}
      {choosing && <PlanModal account={account} onClose={() => setChoosing(false)} />}
      {leaving && <LeaveModal account={account} onClose={() => setLeaving(false)} />}
      {fitting && (
        <SyncFitDialog
          onClose={() => setFitting(false)}
          onSeePlans={() => {
            setFitting(false);
            setChoosing(true);
          }}
        />
      )}
    </>
  );
}

/* ---------------------------------- vault --------------------------------- */

function SetUpCard() {
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = checkNewPassword(pw, confirm);
    if (bad) return setError(bad);
    setBusy(true);
    setError(null);
    try {
      setRecoveryKey(await setUpSync(pw));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form onSubmit={submit}>
        <Card>
          <Row
            setting="sync-setup"
            label="Create a sync password"
            desc={`Your library is encrypted with it before it leaves this ${HERE}. You'll enter it once on each new device.`}
            alignTop
          >
            <PasswordFields value={pw} confirm={confirm} onChange={setPw} onConfirm={setConfirm} />
          </Row>
          <Row label="" alignTop>
            <PrimaryButton type="submit" disabled={busy || !pw}>
              {busy ? "Turning on…" : "Turn on sync"}
            </PrimaryButton>
          </Row>
        </Card>
      </form>
      {error && <Footnote>{error}</Footnote>}
      {recoveryKey && <RecoveryKeyModal recoveryKey={recoveryKey} onDone={() => setRecoveryKey(null)} />}
    </>
  );
}

/** The code in a scanned QR link, as the other device shows it. */
function parseScanned(link: string | null): string {
  const parsed = link ? parseLink(link) : null;
  return parsed ? formatLinkCode(parsed.secret) : "";
}

function UnlockCard() {
  // Arrived by scanning the other device's QR code: its code is filled in, one press links this one.
  const [mode, setMode] = useState<"password" | "recovery" | "link">(scannedLink() ? "link" : "password");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState(() => parseScanned(scannedLink()));
  const [recovery, setRecovery] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === "recovery") {
      const bad = checkNewPassword(newPw, confirm);
      if (bad) return setError(bad);
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === "password") await unlockSync(pw);
      else if (mode === "link") await linkThisDevice(code);
      else await recoverSync(recovery, newPw);
      setScannedLink(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form onSubmit={submit}>
        <Card>
          {mode === "link" ? (
            <Row
              setting="sync-unlock"
              label="Code from your other device"
              desc="On a device that's already syncing: Settings → Sync → Add a device."
              alignTop
            >
              <div className="w-72">
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="XXXXX-XXXXX-XXXXX-…"
                  spellCheck={false}
                  className={`${inputClass} font-mono`}
                />
              </div>
            </Row>
          ) : mode === "password" ? (
            <Row
              setting="sync-unlock"
              label="Enter your sync password"
              desc={`Your library is already syncing from another device. Enter the sync password you chose there to bring it to this ${HERE}.`}
              alignTop
            >
              <div className="w-72">
                <input
                  type="password"
                  autoComplete="current-password"
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                  placeholder="Sync password"
                  className={inputClass}
                />
              </div>
            </Row>
          ) : (
            <>
              <Row setting="sync-unlock" label="Recovery key" desc="40 characters, like 7K3QX-…" alignTop>
                <div className="w-72">
                  <input
                    value={recovery}
                    onChange={(e) => setRecovery(e.target.value)}
                    placeholder="XXXXX-XXXXX-XXXXX-…"
                    spellCheck={false}
                    className={`${inputClass} font-mono`}
                  />
                </div>
              </Row>
              <Row setting="sync-unlock" label="New sync password" desc="Replaces the forgotten one on all your devices." alignTop>
                <PasswordFields
                  value={newPw}
                  confirm={confirm}
                  onChange={setNewPw}
                  onConfirm={setConfirm}
                  label="New password"
                />
              </Row>
            </>
          )}
          <Row label="" alignTop>
            <div className="flex flex-col items-end gap-2">
              <PrimaryButton
                type="submit"
                disabled={busy || (mode === "password" ? !pw : mode === "link" ? !code : !recovery || !newPw)}
              >
                {busy ? "Unlocking…" : mode === "link" ? "Link this device" : "Unlock"}
              </PrimaryButton>
              <div className="flex gap-3">
                {(["password", "link", "recovery"] as const)
                  .filter((m) => m !== mode)
                  .map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        setMode(m);
                        setError(null);
                      }}
                      className="text-[12px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
                    >
                      {m === "password"
                        ? "Use your password"
                        : m === "link"
                          ? "Use a code from your other device"
                          : "Forgot it? Use your recovery key"}
                    </button>
                  ))}
              </div>
            </div>
          </Row>
        </Card>
      </form>
      {error && <Footnote>{error}</Footnote>}
    </>
  );
}

function OnCard({ status, onSignOut }: { status: SyncStatus; onSignOut: () => void }) {
  const [changing, setChanging] = useState(false);
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [confirmNewKey, setConfirmNewKey] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newLocal, setNewLocal] = useState(false);
  useEffect(() => void newNotebooksLocal().then(setNewLocal).catch(() => {}), []);

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setNote(null);
    try {
      await fn();
    } catch (err) {
      setNote(message(err));
    } finally {
      setBusy(null);
    }
  };

  const savePassword = (e: FormEvent) => {
    e.preventDefault();
    const bad = checkNewPassword(pw, confirm);
    if (bad) return setNote(bad);
    void run("password", async () => {
      await changeSyncPassword(pw);
      setChanging(false);
      setPw("");
      setConfirm("");
      setNote("Sync password changed. Other devices keep syncing; use the new one on your next device.");
    });
  };

  return (
    <>
      <Card>
        <Row
          setting="sync-status"
          label="Status"
          desc={
            status.error
              ? `Couldn't sync: ${status.error}`
              : status.storageFull
                ? "Your sync storage is full. Changes that fit keep syncing; the rest waits here until you free up space, pick what syncs, or choose a bigger plan."
              : (status.lastSyncAt ? `Up to date · last synced ${formatTime(status.lastSyncAt)}` : "Syncing…") +
                (status.tooLarge
                  ? ` · ${status.tooLarge === 1 ? "1 file is" : `${status.tooLarge} files are`} over 100 MB, too large to sync: ${status.tooLarge === 1 ? "it stays" : "they stay"} on this device (Data & Storage lists ${status.tooLarge === 1 ? "it" : "them"})`
                  : "")
          }
        >
          <span
            className={`inline-block h-2 w-2 rounded-full ${status.error || status.storageFull ? "bg-danger" : "bg-accent"}`}
          />
        </Row>
        <Row setting="sync-add-device" label="Add a device" desc="Show a one-time code to scan or type on your new device, instead of your password.">
          <GhostButton onClick={() => setAdding(true)}>Add a device…</GhostButton>
        </Row>
        <Row
          setting="sync-api-keys"
          label="Sync API keys"
          desc="Your AI provider keys, encrypted like everything else, so other devices work without re-entering them."
        >
          <Toggle checked={status.syncApiKeys} onChange={(v) => void setSyncApiKeys(v)} label="Sync API keys" />
        </Row>
        {platform.kind === "desktop" && (
          <Row
            setting="sync-new-notebooks"
            label="Sync new notebooks"
            desc={`Off: new notebooks start out on this ${HERE} only. Change any notebook in its Edit dialog, and single sources, chats and studio outputs with the cloud icon on their row.`}
          >
            <Toggle
              checked={!newLocal}
              onChange={(v) => {
                setNewLocal(!v);
                void setNewNotebooksLocal(!v);
              }}
              label="Sync new notebooks"
            />
          </Row>
        )}
        <Row setting="sync-password" label="Sync password" desc="Change it on every device at once." alignTop={changing}>
          {changing ? (
            <form onSubmit={savePassword} className="flex flex-col items-end gap-2">
              <PasswordFields value={pw} confirm={confirm} onChange={setPw} onConfirm={setConfirm} label="New password" />
              <div className="flex gap-2">
                <GhostButton onClick={() => setChanging(false)}>Cancel</GhostButton>
                <PrimaryButton type="submit" disabled={busy === "password" || !pw}>
                  {busy === "password" ? "Saving…" : "Save"}
                </PrimaryButton>
              </div>
            </form>
          ) : (
            <GhostButton onClick={() => setChanging(true)}>Change…</GhostButton>
          )}
        </Row>
        <Row setting="sync-recovery-key" label="Recovery key" desc="Lost it? Make a new one; the old one stops working.">
          <GhostButton onClick={() => setConfirmNewKey(true)} disabled={busy !== null}>
            New recovery key…
          </GhostButton>
        </Row>
        <Row
          setting="sync-sign-out"
          label={`Sign out on this ${HERE}`}
          desc={`Stops syncing here and forgets the key${status.account ? `, and signs this ${HERE} out of your account` : ""}. You choose whether your notebooks stay on this ${HERE}.`}
        >
          <GhostButton onClick={onSignOut} disabled={busy !== null}>
            Sign out…
          </GhostButton>
        </Row>
      </Card>
      {note && <Footnote>{note}</Footnote>}
      {confirmNewKey && (
        <Modal title="Make a new recovery key?" onClose={() => setConfirmNewKey(false)}>
          <p className="text-[13px] leading-relaxed text-ink-2">
            Your current recovery key will stop working. You'll see the new one once, so have somewhere ready to save it.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <GhostButton onClick={() => setConfirmNewKey(false)}>Cancel</GhostButton>
            <PrimaryButton
              onClick={() => {
                setConfirmNewKey(false);
                void run("recovery", async () => setRecoveryKey(await newSyncRecoveryKey()));
              }}
            >
              Make a new key
            </PrimaryButton>
          </div>
        </Modal>
      )}
      {recoveryKey && <RecoveryKeyModal recoveryKey={recoveryKey} onDone={() => setRecoveryKey(null)} />}
      {adding && <AddDeviceModal onClose={() => setAdding(false)} />}
    </>
  );
}

export default function SyncSection() {
  const status = useSyncStatus();
  // Held here: signing out replaces the card that opened it.
  const [signingOut, setSigningOut] = useState(false);
  // Fresh plan and storage figures whenever the section is opened.
  useEffect(() => void refreshAccount().catch(() => {}), []);
  return (
    <div>
      <SectionTitle
        title="Sync"
        desc="Use BrewLM on all your devices, even when your main computer is off. Everything is encrypted on your device first: the sync server only ever stores data it can't read."
      />
      {status.state === "signed-out" && <SignInCard />}
      {status.account && <AccountCard account={status.account} />}
      {status.state === "setup" && <SetUpCard />}
      {status.state === "locked" && <UnlockCard />}
      {/* The wrong account: a way out before this device's notebooks join it. */}
      {status.account && (status.state === "setup" || status.state === "locked") && (
        <button
          type="button"
          onClick={() => void signOutOfSync()}
          className="mb-2 ml-1 text-[12px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
        >
          Not the right account? Sign out
        </button>
      )}
      {status.state === "on" && <OnCard status={status} onSignOut={() => setSigningOut(true)} />}
      {signingOut && <SignOutDialog here={HERE} onClose={() => setSigningOut(false)} />}
      {status.state !== "on" && status.error && <Footnote>{status.error}</Footnote>}
      <Footnote>
        Your sync password never leaves this device. If you lose both it and your recovery key, the synced copy can't be
        recovered — the notebooks on your devices are unaffected.
      </Footnote>
    </div>
  );
}
