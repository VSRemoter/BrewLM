/** Settings → Sync → Sign out: keep what's on this device, or remove it all. */
import { useEffect, useState } from "react";
import { eraseDevice, onlyOnThisDevice, type OnlyHere } from "../../lib/eraseDevice";
import { signOutOfSync } from "../../lib/sync";
import { GhostButton, Modal, PrimaryButton } from "../ui";

/** How often what's only on this device is looked at again (uploads may finish meanwhile). */
const RECHECK_MS = 2000;
/** Names listed before "and 3 more". */
const LISTED = 5;

const losesAnything = (o: OnlyHere) => o.unsynced || o.kept.length > 0;

function Choice({ on, title, text, onPick, disabled }: { on: boolean; title: string; text: string; onPick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onPick}
      disabled={disabled}
      className={`flex w-full items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors ${
        on ? "border-accent" : "border-edge hover:border-ink-3"
      }`}
    >
      <span
        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${on ? "border-accent" : "border-ink-3"}`}
      >
        {on && <span className="h-2 w-2 rounded-full bg-accent" />}
      </span>
      <span className="min-w-0">
        <span className="block text-[13.5px] font-semibold text-ink">{title}</span>
        <span className="block text-[12.5px] leading-relaxed text-ink-3">{text}</span>
      </span>
    </button>
  );
}

export default function SignOutDialog({ here, onClose }: { here: string; onClose: () => void }) {
  const [remove, setRemove] = useState(false);
  const [only, setOnly] = useState<OnlyHere | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!remove || busy) return;
    let gone = false;
    const look = () =>
      onlyOnThisDevice().then(
        (o) => !gone && setOnly(o),
        (e) => !gone && setError(e instanceof Error ? e.message : String(e))
      );
    void look();
    const timer = setInterval(look, RECHECK_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [remove, busy]);

  // Agreeing covers what was listed then, nothing that turned up since.
  const listed = JSON.stringify(only);
  useEffect(() => setAgreed(false), [listed]);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!remove) {
        await signOutOfSync();
        onClose();
        return;
      }
      const now = await onlyOnThisDevice();
      if (losesAnything(now) && !(agreed && JSON.stringify(now) === listed)) {
        setOnly(now);
        setBusy(false);
        return;
      }
      await eraseDevice({ signOut: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const loses = only && losesAnything(only);
  return (
    <Modal
      title={`Sign out on this ${here}?`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <GhostButton onClick={onClose} disabled={busy}>
            Cancel
          </GhostButton>
          {remove ? (
            <button
              onClick={() => void go()}
              disabled={busy || !only || (!!loses && !agreed)}
              className="rounded-full bg-danger px-4 py-2 text-[13px] font-medium text-white transition-opacity hover:opacity-85 disabled:opacity-40"
            >
              {busy ? "Removing…" : "Sign out and remove"}
            </button>
          ) : (
            <PrimaryButton onClick={() => void go()} disabled={busy}>
              Sign out
            </PrimaryButton>
          )}
        </>
      }
    >
      <div role="radiogroup" aria-label={`What happens to this ${here}`} className="flex flex-col gap-2">
        <Choice
          on={!remove}
          title={`Keep my notebooks on this ${here}`}
          text={`Your notebooks and AI keys stay, and still open without an account. Anyone using this ${here} can open them too.`}
          onPick={() => setRemove(false)}
          disabled={busy}
        />
        <Choice
          on={remove}
          title={`Remove everything from this ${here}`}
          text="Erases the notebooks, chats, settings and AI keys here. What has synced stays in your account and on your other devices."
          onPick={() => setRemove(true)}
          disabled={busy}
        />
      </div>
      {remove && !only && !error && <p className="mt-3 text-[12.5px] text-ink-3">Checking what has synced…</p>}
      {remove && only && loses && (
        <div className="mt-3 rounded-xl border border-danger-edge bg-danger-bg px-4 py-3 text-[12.5px] leading-relaxed text-ink-2">
          {only.unsynced && (
            <p>
              <b>Some changes or files may not be in your account yet.</b> Keep BrewLM open and online for a moment; this
              goes away once they are.
            </p>
          )}
          {only.kept.length > 0 && (
            <div className={only.unsynced ? "mt-2" : ""}>
              <b>Only on this {here}, and would be gone for good:</b>
              <ul className="mt-1 list-disc pl-4">
                {only.kept.slice(0, LISTED).map((k, i) => (
                  <li key={i} className="break-words">
                    {k}
                  </li>
                ))}
                {only.kept.length > LISTED && <li>and {only.kept.length - LISTED} more</li>}
              </ul>
            </div>
          )}
          <label className="mt-3 flex cursor-pointer items-center gap-2 font-medium text-ink">
            <input type="checkbox" checked={agreed} disabled={busy} onChange={(e) => setAgreed(e.target.checked)} />
            Remove everything anyway
          </label>
        </div>
      )}
      {error && <p className="mt-3 text-[12.5px] text-danger">{error}</p>}
    </Modal>
  );
}
