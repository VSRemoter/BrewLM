/**
 * Messages typed while the AI is still answering (Enter, or /queue <text>).
 *
 * Each chat has its own queue, kept outside the chat panel so it survives a
 * switch to another chat or notebook: nothing queued in one chat can be sent
 * into another, and coming back picks up where it left off. A failed answer
 * pauses the chat's queue (no firing into an error loop) until the user resumes.
 */

export interface QueuedMessage<R = unknown> {
  id: string;
  text: string;
  /** @ menu picks made while typing it. */
  refs: R[];
  /** The picture an /edit or /remix was aimed at. */
  imageId?: string;
}

export interface ChatQueueState<R = unknown> {
  items: readonly QueuedMessage<R>[];
  /** Set when an answer failed; nothing is taken until resume(). */
  paused: boolean;
}

const EMPTY: ChatQueueState<never> = Object.freeze({ items: Object.freeze([]), paused: false });

export function createChatQueues<R = unknown>() {
  const queues = new Map<string, ChatQueueState<R>>();
  const draining = new Set<string>();
  const listeners = new Set<() => void>();
  let seq = 0;

  const get = (chatId: string): ChatQueueState<R> => queues.get(chatId) ?? EMPTY;
  const put = (chatId: string, next: ChatQueueState<R>) => {
    if (!next.items.length) queues.delete(chatId);
    else queues.set(chatId, next);
    for (const l of listeners) l();
  };

  return {
    /** Same object until the chat's queue changes (safe for useSyncExternalStore). */
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Adds to the end; returns the new message's 1-based position. */
    enqueue(chatId: string, text: string, opts: { refs?: R[]; imageId?: string } = {}): number {
      const q = get(chatId);
      const items = [...q.items, { id: `q${++seq}`, text, refs: opts.refs ?? [], imageId: opts.imageId }];
      put(chatId, { items, paused: q.paused });
      return items.length;
    },
    remove(chatId: string, id: string) {
      const q = get(chatId);
      if (!q.items.some((m) => m.id === id)) return;
      put(chatId, { ...q, items: q.items.filter((m) => m.id !== id) });
    },
    clear(chatId: string) {
      if (queues.has(chatId)) put(chatId, { items: [], paused: false });
    },
    /** Removes and returns the next message, or nothing when empty or paused. */
    take(chatId: string): QueuedMessage<R> | undefined {
      const q = get(chatId);
      if (q.paused || !q.items.length) return undefined;
      const [next, ...rest] = q.items;
      put(chatId, { ...q, items: rest });
      return next;
    },
    /** True when there's something to send now. */
    ready(chatId: string) {
      const q = get(chatId);
      return !q.paused && q.items.length > 0;
    },
    pause(chatId: string) {
      const q = get(chatId);
      if (q.items.length && !q.paused) put(chatId, { ...q, paused: true });
    },
    resume(chatId: string) {
      const q = get(chatId);
      if (q.paused) put(chatId, { ...q, paused: false });
    },
    /** One drain loop per chat, even with the chat open in two panes. */
    startDrain(chatId: string): boolean {
      if (draining.has(chatId)) return false;
      draining.add(chatId);
      return true;
    },
    endDrain(chatId: string) {
      draining.delete(chatId);
    },
    isDraining(chatId: string) {
      return draining.has(chatId);
    },
  };
}

export type ChatQueues<R = unknown> = ReturnType<typeof createChatQueues<R>>;

/** One line for a chip: whitespace collapsed (CSS truncates the rest). */
export function queueLabel(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
