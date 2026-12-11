import { describe, expect, it, vi } from "vitest";
import { createChatQueues, queueLabel } from "./chatQueue";

describe("chat queues", () => {
  it("sends in the order typed", () => {
    const q = createChatQueues<string>();
    expect(q.enqueue("a", "first")).toBe(1);
    expect(q.enqueue("a", "second", { refs: ["src1"] })).toBe(2);
    expect(q.take("a")?.text).toBe("first");
    const next = q.take("a");
    expect(next?.text).toBe("second");
    expect(next?.refs).toEqual(["src1"]);
    expect(q.take("a")).toBeUndefined();
  });

  it("keeps each chat's queue to itself", () => {
    const q = createChatQueues();
    q.enqueue("a", "for a");
    q.enqueue("b", "for b");
    expect(q.take("b")?.text).toBe("for b");
    expect(q.take("b")).toBeUndefined();
    expect(q.get("a").items.map((m) => m.text)).toEqual(["for a"]);
    expect(q.get("c").items).toEqual([]);
  });

  it("removes one message by id, even with the same text twice", () => {
    const q = createChatQueues();
    q.enqueue("a", "again");
    q.enqueue("a", "again");
    q.enqueue("a", "other");
    const [, second] = q.get("a").items;
    q.remove("a", second.id);
    expect(q.get("a").items.map((m) => m.text)).toEqual(["again", "other"]);
    expect(q.get("a").items[0].id).not.toBe(second.id);
  });

  it("keeps the picture an /edit was aimed at", () => {
    const q = createChatQueues();
    q.enqueue("a", "/edit make it blue", { imageId: "img1" });
    expect(q.take("a")?.imageId).toBe("img1");
  });

  it("holds a paused queue until it's resumed", () => {
    const q = createChatQueues();
    q.enqueue("a", "one");
    q.enqueue("a", "two");
    q.pause("a");
    expect(q.get("a").paused).toBe(true);
    expect(q.ready("a")).toBe(false);
    expect(q.take("a")).toBeUndefined();
    // Still there, and more can join while paused.
    q.enqueue("a", "three");
    expect(q.get("a").items.map((m) => m.text)).toEqual(["one", "two", "three"]);
    expect(q.get("a").paused).toBe(true);
    q.resume("a");
    expect(q.ready("a")).toBe(true);
    expect(q.take("a")?.text).toBe("one");
  });

  it("doesn't pause an empty queue, and forgets the pause once emptied", () => {
    const q = createChatQueues();
    q.pause("a");
    expect(q.get("a").paused).toBe(false);
    q.enqueue("a", "one");
    q.pause("a");
    q.remove("a", q.get("a").items[0].id);
    expect(q.get("a").paused).toBe(false);
    q.enqueue("a", "fresh");
    expect(q.ready("a")).toBe(true);
  });

  it("clears one chat without touching another", () => {
    const q = createChatQueues();
    q.enqueue("a", "x");
    q.enqueue("a", "y");
    q.enqueue("b", "z");
    q.clear("a");
    expect(q.get("a").items).toEqual([]);
    expect(q.get("b").items).toHaveLength(1);
  });

  it("returns the same snapshot until something changes, and tells listeners", () => {
    const q = createChatQueues();
    const listener = vi.fn();
    const stop = q.subscribe(listener);
    const empty = q.get("a");
    expect(q.get("a")).toBe(empty);
    q.enqueue("a", "one");
    const one = q.get("a");
    expect(one).not.toBe(empty);
    expect(q.get("a")).toBe(one);
    expect(listener).toHaveBeenCalledTimes(1);
    q.remove("a", "nope"); // no such message: no change, no call
    q.resume("a"); // not paused: no change
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    q.take("a");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("lets one drain run per chat", () => {
    const q = createChatQueues();
    expect(q.startDrain("a")).toBe(true);
    expect(q.startDrain("a")).toBe(false);
    expect(q.startDrain("b")).toBe(true);
    expect(q.isDraining("a")).toBe(true);
    q.endDrain("a");
    expect(q.isDraining("a")).toBe(false);
    expect(q.startDrain("a")).toBe(true);
  });
});

describe("queueLabel", () => {
  it("puts a message on one line", () => {
    expect(queueLabel("  Explain\n\nBayes'   theorem\t ")).toBe("Explain Bayes' theorem");
  });
});
