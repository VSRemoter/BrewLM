/** Which Settings section opens next (Settings → SettingsPage reads it once as it opens). */
export type SettingsSectionId = "appearance" | "ai" | "local" | "studio" | "audio" | "usage" | "data" | "sync" | "sharing" | "about";

let next: SettingsSectionId | null = null;
let nextAnchor: string | null = null;

/**
 * Open Settings on this section next time (e.g. from a "BrewLM AI limit reached" notice).
 * `anchor` names a part of the section to scroll to (takeSettingsAnchor).
 */
export function openSettingsAt(id: SettingsSectionId, anchor?: string): void {
  next = id;
  nextAnchor = anchor ?? null;
}

/** The part of a section Settings was asked to scroll to, without using it up. */
export function peekSettingsAnchor(): string | null {
  return nextAnchor;
}

/** True once if Settings was opened to scroll to this part of a section. */
export function takeSettingsAnchor(anchor: string): boolean {
  if (nextAnchor !== anchor) return false;
  nextAnchor = null;
  return true;
}

/** The section asked for, once; null for the default. */
export function takeSettingsSection(): SettingsSectionId | null {
  const id = next;
  next = null;
  return id;
}

const SECTION_EVENT = "brewlm:settings-section";

/** Switch the open Settings page to this section (SettingsPage listens). */
export function goToSettingsSection(id: SettingsSectionId): void {
  window.dispatchEvent(new CustomEvent(SECTION_EVENT, { detail: id }));
}

/** Listen for goToSettingsSection; returns the unsubscribe. */
export function onSettingsSection(fn: (id: SettingsSectionId) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<SettingsSectionId>).detail);
  window.addEventListener(SECTION_EVENT, handler);
  return () => window.removeEventListener(SECTION_EVENT, handler);
}

let scanned: string | null = null;

/** This device opened another one's "Add a device" QR code: Settings → Sync fills it in after sign-in. */
export function setScannedLink(link: string | null): void {
  scanned = link;
}
export const scannedLink = (): string | null => scanned;

/** Why the plan picker was asked for: "ai" = to get BrewLM AI, so an account that already has it skips it. */
let planPicker: "ai" | "any" | null = null;

/** Open the plan picker as Settings → Sync shows the account next (a "See plans" button). */
export function requestPlanPicker(reason: "ai" | "any" = "any"): void {
  planPicker = reason;
}

/**
 * Whether to open the plan picker, once. `hasAi`: the account is already on a
 * plan with BrewLM AI (someone signing in on a new device with the plan they
 * bought elsewhere), so a request made to get the AI is dropped.
 */
export function takePlanPicker(hasAi: boolean): boolean {
  const asked = planPicker;
  planPicker = null;
  return asked === "any" || (asked === "ai" && !hasAi);
}
