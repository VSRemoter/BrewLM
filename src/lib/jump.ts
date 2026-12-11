/**
 * "Go to this place in that notebook" (⌘K results): the switcher leaves a jump
 * for the notebook, the notebook's view takes it once its tab is showing and
 * what it points at has loaded. A chat jump hands the message on to the chat
 * panel the same way, which scrolls to it and lights it up.
 */
import { useCallback, useEffect, useState } from "react";
import type { CiteTarget } from "./citations";

export type Jump =
  /** Open a source in the viewer, at a place when given. */
  | { kind: "source"; sourceId: string; target?: CiteTarget }
  /** Show a chat, scrolled to a message when given. */
  | { kind: "chat"; chatId: string; messageId?: string }
  /** Open a Studio output. */
  | { kind: "studio"; artifactId: string };

const EVENT = "brewlm:jump";
/** One waiting jump per notebook (a newer one replaces it). */
const pending = new Map<string, Jump>();

export function requestJump(notebookId: string, jump: Jump): void {
  pending.set(notebookId, jump);
  window.dispatchEvent(new CustomEvent(EVENT, { detail: notebookId }));
}

/** The jump waiting for this notebook, and a call to mark it done. */
export function usePendingJump(notebookId: string): [Jump | null, () => void] {
  const [jump, setJump] = useState<Jump | null>(() => pending.get(notebookId) ?? null);
  useEffect(() => {
    setJump(pending.get(notebookId) ?? null);
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail === notebookId) setJump(pending.get(notebookId) ?? null);
    };
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, [notebookId]);
  const done = useCallback(() => {
    pending.delete(notebookId);
    setJump(null);
  }, [notebookId]);
  return [jump, done];
}

const MSG_EVENT = "brewlm:jump-message";
/** A message to scroll to, by chat. */
const pendingMessage = new Map<string, string>();

export function requestMessageFocus(chatId: string, messageId: string): void {
  pendingMessage.set(chatId, messageId);
  window.dispatchEvent(new CustomEvent(MSG_EVENT, { detail: chatId }));
}

/** The message waiting to be shown in this chat, and a call to mark it done. */
export function usePendingMessage(chatId: string | null): [string | null, () => void] {
  const [id, setId] = useState<string | null>(() => (chatId ? pendingMessage.get(chatId) ?? null : null));
  useEffect(() => {
    setId(chatId ? pendingMessage.get(chatId) ?? null : null);
    if (!chatId) return;
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail === chatId) setId(pendingMessage.get(chatId) ?? null);
    };
    window.addEventListener(MSG_EVENT, on);
    return () => window.removeEventListener(MSG_EVENT, on);
  }, [chatId]);
  const done = useCallback(() => {
    if (chatId) pendingMessage.delete(chatId);
    setId(null);
  }, [chatId]);
  return [id, done];
}
