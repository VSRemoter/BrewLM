/**
 * Which sources chat reads in a notebook, as ticked in the Sources list
 * (null = all of them). Kept per notebook on this device: a convenience,
 * like a remembered tab, so browser storage is enough and losing it just
 * means chat reads everything again.
 */
const key = (notebookId: string) => `brewlm.chatSources.${notebookId}`;

export function loadChatPick(notebookId: string): ReadonlySet<string> | null {
  try {
    const raw = localStorage.getItem(key(notebookId));
    const ids = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(ids) && ids.length > 0 ? new Set(ids.filter((x): x is string => typeof x === "string")) : null;
  } catch {
    return null;
  }
}

export function saveChatPick(notebookId: string, ids: ReadonlySet<string> | null): void {
  try {
    if (ids && ids.size > 0) localStorage.setItem(key(notebookId), JSON.stringify([...ids]));
    else localStorage.removeItem(key(notebookId));
  } catch {
    /* not kept this time: chat reads everything next session */
  }
}
