/**
 * BrewLM AI turns itself on when someone gets a plan that includes it, so
 * nobody has to find Settings → AI Model after paying.
 *
 * - Bought on this device: the provider is switched to BrewLM AI once, when the
 *   plan arrives. Whatever they pick afterwards stays.
 * - Any other device on the account: nothing is written, since that could
 *   overrule a choice synced from elsewhere. loadSettings uses BrewLM AI there
 *   when no provider was ever picked and there's no key to use instead.
 */
import { defaultModelFor, loadSettings, patchSettings } from "./settings";
import { announceChanges, isAiPlan, onSyncStatus, takeAiCheckout } from "./sync";

async function planArrived(): Promise<void> {
  if (!(await takeAiCheckout())) return;
  const { provider } = await loadSettings();
  // Already on it (the setup tour got there first): keep the model they have.
  await patchSettings(provider === "brewlm" ? { provider } : { provider: "brewlm", model: defaultModelFor("brewlm") });
}

/** Follow the account's plan for as long as the app is open; returns a stop. */
export function followAiPlan(): () => void {
  let had = false;
  return onSyncStatus((s) => {
    const has = isAiPlan(s.account?.plan);
    if (has === had) return;
    had = has;
    void (has ? planArrived() : Promise.resolve())
      .catch((e) => console.warn("BrewLM AI:", e))
      // The plan changes what loadSettings answers, so open screens read it again.
      .then(() => announceChanges({ tables: new Set(["settings"]), notebookIds: new Set(), chatIds: new Set() }));
  });
}
