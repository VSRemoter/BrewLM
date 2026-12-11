/**
 * Temporary chats: a chat whose id starts with "temp:" lives only on screen.
 * db.ts saves nothing for it (no messages, reasoning, look-ups or chat
 * updates), so it never reaches the database, Sync or ⌘K search, and it's gone
 * when it's turned off or BrewLM closes. Its messages get "temp:" ids too.
 */
export const TEMP_PREFIX = "temp:";

export function isTempId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(TEMP_PREFIX);
}

export function newTempId(): string {
  return `${TEMP_PREFIX}${crypto.randomUUID()}`;
}
