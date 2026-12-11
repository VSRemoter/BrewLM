// ⌘K library search: snippet and highlight building, per-source caps, and the
// queries themselves on the real schema (db.ts) and the SQLite build the web
// app uses, with `$n` placeholders bound as platform/webDbWorker.ts does.
import sqlite3InitModule, { type Database } from "@sqlite.org/sqlite-wasm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SqlDb } from "../platform/types";

let raw: Database;

function binds(sql: string, bind?: unknown[]) {
  if (!bind?.length) return undefined;
  const values = bind.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v));
  if (!/\$\d/.test(sql)) return values;
  const named: Record<string, unknown> = {};
  values.forEach((v, i) => {
    if (new RegExp(`\\$${i + 1}(?!\\d)`).test(sql)) named[`$${i + 1}`] = v;
  });
  return named;
}
const sqlDb: SqlDb = {
  execute: async (sql, bind) => {
    raw.exec({ sql, bind: binds(sql, bind) as never });
    return { rowsAffected: raw.changes(), lastInsertId: 0 } as never;
  },
  select: async <T,>(sql: string, bind?: unknown[]) => raw.selectObjects(sql, binds(sql, bind) as never) as T,
  close: async () => true,
};

vi.mock("../platform", () => ({
  platform: { kind: "desktop", openDb: async () => sqlDb, kv: { get: async () => null, set: async () => {}, delete: async () => {} } },
}));

const db = await import("./db");
const {
  artifactText,
  capPerKey,
  highlightParts,
  likePattern,
  placeBefore,
  plainText,
  searchLibrary,
  searchWords,
  snippetAround,
} = await import("./librarySearch");

const joined = (parts: { text: string }[]) => parts.map((p) => p.text).join("");
const bold = (parts: { text: string; hit: boolean }[]) => parts.filter((p) => p.hit).map((p) => p.text);

describe("search words and LIKE patterns", () => {
  it("lowercases, splits and drops repeats", () => {
    expect(searchWords("  Krebs  CYCLE krebs ")).toEqual(["krebs", "cycle"]);
  });
  it("takes %, _ and \\ literally", () => {
    expect(likePattern("50%_a\\b")).toBe("%50\\%\\_a\\\\b%");
  });
});

describe("highlightParts", () => {
  it("marks every searched word, case ignored, longest first", () => {
    const parts = highlightParts("Apoptosis is programmed cell death; apoptotic cells shrink.", ["apopto", "apoptosis"]);
    expect(joined(parts)).toBe("Apoptosis is programmed cell death; apoptotic cells shrink.");
    expect(bold(parts)).toEqual(["Apoptosis", "apopto"]);
  });
  it("leaves text without matches as one run", () => {
    expect(highlightParts("nothing here", ["zzz"])).toEqual([{ text: "nothing here", hit: false }]);
  });
  it("treats regex characters in words literally", () => {
    expect(bold(highlightParts("uses C++ and C#", ["c++"]))).toEqual(["C++"]);
  });
});

describe("snippetAround", () => {
  const long = `${"Intro words go here. ".repeat(20)}The Krebs cycle runs in the mitochondrial matrix and makes NADH. ${"More text follows after. ".repeat(20)}`;

  it("cuts one line around the match, with ellipses where it was cut", () => {
    const s = snippetAround(long, ["krebs"])!;
    const text = joined(s.parts);
    expect(text.startsWith("…")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    expect(text.length).toBeLessThan(180);
    expect(bold(s.parts)).toEqual(["Krebs"]);
    expect(long.slice(s.at, s.at + 5)).toBe("Krebs");
    // The match sits near the start, so a one-line truncation still shows it.
    expect(text.indexOf("Krebs")).toBeLessThan(60);
  });

  it("centres on the longest word and still bolds the others", () => {
    const s = snippetAround(long, ["the", "mitochondrial"])!;
    expect(bold(s.parts)).toContain("mitochondrial");
    expect(bold(s.parts).some((w) => w.toLowerCase() === "the")).toBe(true);
  });

  it("drops page markers and markdown from the line", () => {
    const s = snippetAround("[Page 3]\n**Bold** term: `glycolysis` makes ATP", ["glycolysis"])!;
    expect(joined(s.parts)).toBe("Bold term: glycolysis makes ATP");
  });

  it("is null when nothing matches", () => {
    expect(snippetAround("no match", ["krebs"])).toBeNull();
  });
});

describe("placeBefore", () => {
  it("finds the last page or slide marker before the match", () => {
    const t = "[Page 11]\nfoo\n[Page 12]\nbar baz";
    expect(placeBefore(t, t.indexOf("baz"))).toEqual({ page: 12 });
    const deck = "[Slide 4] title [Slide 5] body";
    expect(placeBefore(deck, deck.indexOf("body"))).toEqual({ slide: 5 });
  });
  it("finds a transcript's line timestamp", () => {
    const t = "[0:05] hello\n[1:02:03] the term";
    expect(placeBefore(t, t.indexOf("term"))).toEqual({ time: 3723 });
  });
  it("is empty without markers", () => {
    expect(placeBefore("plain text", 5)).toEqual({});
  });
});

describe("capPerKey", () => {
  const hits = [
    { src: "robbins", snip: "a" },
    { src: "robbins", snip: "b" },
    { src: "robbins", snip: "c" },
    { src: "guyton", snip: "a" },
    { src: "robbins", snip: "d" },
    { src: "notes", snip: "x" },
    { src: "guyton", snip: "a" },
  ];
  it("keeps at most n per source so one textbook can't crowd the rest out", () => {
    const out = capPerKey(hits, (h) => h.src, 2, 10);
    expect(out.map((h) => `${h.src}:${h.snip}`)).toEqual(["robbins:a", "robbins:b", "guyton:a", "notes:x", "guyton:a"]);
  });
  it("drops repeated passages of a source and stops at the max", () => {
    const out = capPerKey(hits, (h) => h.src, 2, 10, (h) => h.snip);
    expect(out.map((h) => `${h.src}:${h.snip}`)).toEqual(["robbins:a", "robbins:b", "guyton:a", "notes:x"]);
    expect(capPerKey(hits, (h) => h.src, 2, 3)).toHaveLength(3);
  });
});

describe("artifactText / plainText", () => {
  it("reads a quiz's strings, not its keys, ids or files", () => {
    const data = JSON.stringify({
      questions: [{ id: "q1", question: "What does **apoptosis** mean?", choices: ["Cell death", "Growth"] }],
      audio: "brewblob:abc.mp3",
      color: "#ff0000",
    });
    const t = artifactText(data);
    expect(t).toContain("What does apoptosis mean?");
    expect(t).toContain("Cell death");
    expect(t).not.toContain("questions");
    expect(t).not.toContain("brewblob");
    expect(t).not.toContain("q1");
  });
  it("reads non-JSON outputs as text", () => {
    expect(artifactText("# Title\n<p>Some <b>html</b></p>")).toBe("Title Some html");
  });
  it("keeps link text, drops the URL", () => {
    expect(plainText("see [the paper](https://x.org) now")).toBe("see the paper now");
  });
});

describe("searchLibrary on the real schema", () => {
  let med: Awaited<ReturnType<typeof db.createNotebook>>;
  let gone: Awaited<ReturnType<typeof db.createNotebook>>;
  let robbinsId = "";
  let chatId = "";
  let msgId = "";

  beforeAll(async () => {
    const sqlite3 = await sqlite3InitModule();
    raw = new sqlite3.oo1.DB(":memory:");
    await db.getDb();
    med = await db.createNotebook("Med Bio");
    gone = await db.createNotebook("Old trash");
    const robbins = await db.addSource(med.id, "pdf", "Robbins Pathology.pdf", "unused");
    robbinsId = robbins.id;
    // Many matching pages in one textbook: only two may show.
    await db.replaceChunks(
      Array.from({ length: 8 }, (_, i) => ({
        id: `r${i}`,
        source_id: robbins.id,
        notebook_id: med.id,
        seq: i,
        page: 410 + i,
        text: `[Page ${410 + i}]\nIn chapter ${i}, coagulative necrosis follows ischemia in most solid organs. Filler ${i}.`,
        embedding: "",
      }))
    );
    const notes = await db.addSource(med.id, "text", "Lecture notes", "unused");
    await db.replaceChunks([
      { id: "n0", source_id: notes.id, notebook_id: med.id, seq: 0, page: null, text: "Liquefactive vs coagulative necrosis, compared.", embedding: "" },
    ]);
    // A recording: its transcript is in `text`, its file is a stored-file reference.
    await sqlDb.execute(
      "INSERT INTO sources (id, notebook_id, type, title, content, text, created_at) VALUES ('rec', $1, 'audio', 'Week 4.m4a', 'brewblob:" +
        "0".repeat(64) +
        ".m4a', $2, 1)",
      [med.id, "[0:05] Welcome back.\n[12:30] Today: coagulative necrosis in the heart."]
    );
    // A media source with no text: its data URL must never be searched.
    await sqlDb.execute(
      "INSERT INTO sources (id, notebook_id, type, title, content, text, created_at) VALUES ('img', $1, 'image', 'scan.png', 'data:image/png;base64,necrosisnecrosis', '', 1)",
      [med.id]
    );
    const chat = await db.createChat(med.id, "Necrosis questions");
    chatId = chat.id;
    await db.addMessage(chat.id, med.id, "user", "What is coagulative necrosis?");
    await new Promise((r) => setTimeout(r, 5)); // the reply is the newer one
    msgId = (await db.addMessage(chat.id, med.id, "assistant", "**Coagulative necrosis** keeps the tissue's outline.")).id;
    await db.addArtifact(med.id, "quiz", "Week 4 quiz", JSON.stringify({ questions: [{ question: "Where is coagulative necrosis typical?", choices: ["Heart"] }] }));
    await db.addArtifact(med.id, "drawing", "necrosis sketch", JSON.stringify({ elements: [] }));
    await db.addArtifact(med.id, "flashcards", "Necrosis cards", JSON.stringify({ cards: [] }));
    // A trashed notebook's matches stay hidden.
    const old = await db.addSource(gone.id, "text", "necrosis old", "unused");
    await db.replaceChunks([
      { id: "o0", source_id: old.id, notebook_id: gone.id, seq: 0, page: null, text: "coagulative necrosis again", embedding: "" },
    ]);
    await db.trashNotebook(gone.id);
  });

  it("is empty under three characters", async () => {
    expect(await searchLibrary("ne")).toEqual({ sources: [], chats: [], studio: [] });
  });

  it("finds passages with their page and notebook, two per source at most", async () => {
    const r = await searchLibrary("coagulative necrosis");
    const robbins = r.sources.filter((h) => h.sourceId === robbinsId);
    expect(robbins).toHaveLength(2);
    expect(robbins[0]).toMatchObject({ title: "Robbins Pathology.pdf", notebookTitle: "Med Bio", where: "p. 410" });
    expect(robbins[0].target).toMatchObject({ page: 410, search: "coagulative necrosis" });
    expect(robbins[0].target?.quote).toContain("coagulative necrosis");
    expect(bold(robbins[0].snippet!).map((w) => w.toLowerCase())).toEqual(["coagulative", "necrosis"]);
    expect(r.sources.some((h) => h.title === "Lecture notes")).toBe(true);
  });

  it("finds a transcript at its time, and never searches files or trashed notebooks", async () => {
    const r = await searchLibrary("necrosis");
    const rec = r.sources.find((h) => h.sourceId === "rec");
    expect(rec).toMatchObject({ where: "12:30", target: { time: 750 } });
    expect(r.sources.some((h) => h.sourceId === "img")).toBe(false);
    expect(r.sources.some((h) => h.notebookId === gone.id)).toBe(false);
  });

  it("requires every word", async () => {
    const r = await searchLibrary("coagulative heart");
    expect(r.sources.map((h) => h.sourceId)).toEqual(["rec"]);
  });

  it("finds chat titles and messages", async () => {
    const r = await searchLibrary("necrosis");
    expect(r.chats[0]).toMatchObject({ chatId, chatTitle: "Necrosis questions" });
    expect(r.chats[0].messageId).toBeUndefined();
    // The title and the newest matching message: two per chat at most.
    expect(r.chats.filter((h) => h.chatId === chatId)).toHaveLength(2);
    const reply = r.chats.find((h) => h.messageId === msgId);
    expect(reply).toMatchObject({ role: "assistant" });
    expect(joined(reply!.snippet!)).toBe("Coagulative necrosis keeps the tissue's outline.");
  });

  it("finds Studio outputs by title and contents, but not drawings", async () => {
    const r = await searchLibrary("necrosis");
    expect(r.studio.map((h) => h.title).sort()).toEqual(["Necrosis cards", "Week 4 quiz"]);
    const quiz = r.studio.find((h) => h.title === "Week 4 quiz")!;
    expect(bold(quiz.snippet!)).toEqual(["necrosis"]);
  });

  it("doesn't match an output by its JSON keys", async () => {
    const r = await searchLibrary("questions");
    expect(r.studio).toHaveLength(0);
  });

  it("takes LIKE wildcards literally", async () => {
    const r = await searchLibrary("100%");
    expect(r.sources).toHaveLength(0);
  });
});
