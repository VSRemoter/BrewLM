import { describe, expect, it, vi } from "vitest";
import type { Source } from "./types";

/** Each transcription, held until the test lets it finish. */
const runs = vi.hoisted(() => ({ started: [] as string[], finish: new Map<string, () => void>(), indexed: [] as string[] }));

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./settings", () => ({ loadSettings: vi.fn(async () => ({ keepRecordings: true })) }));
vi.mock("./db", () => ({
  addSource: vi.fn(async (nb: string, type: string, title: string, content: string, mime: string | null) => ({
    id: `id-${title}`,
    notebook_id: nb,
    type,
    title,
    content,
    mime,
    text: "",
    pinned: 0,
    created_at: 1,
  })),
  setSourceContent: vi.fn(async () => {}),
  setSourceText: vi.fn(async () => {}),
  sourceExists: vi.fn(async () => true),
}));
vi.mock("./blobs", () => ({ MAX_SYNC_FILE_BYTES: 100 * 1024 * 1024, putBlob: async () => "blob:rec.m4a" }));
vi.mock("./audioEncode", () => ({ compressRecording: async () => ({ bytes: new Uint8Array(10), duration: 3600 }) }));
vi.mock("./rag", () => ({ indexInBackground: (s: Source[]) => runs.indexed.push(...s.map((x) => x.id)) }));
vi.mock("./media", () => ({
  describeImage: vi.fn(),
  transcribeAudio: vi.fn(),
  transcribeSource: (src: Source) => {
    runs.started.push(src.id);
    return new Promise<boolean>((resolve) =>
      runs.finish.set(src.id, () => {
        src.text = "[Transcript] …";
        resolve(true);
      })
    );
  },
}));
vi.mock("./extractors", () => ({ extractFileText: vi.fn(), MAX_SOURCE_CHARS: 1 }));

import { ingestFiles, RECORDING_PENDING, recordingQueued } from "./ingest";
import { sourceStatus } from "./sourceStatus";

const tick = () => new Promise((r) => setTimeout(r, 0));
const audio = (name: string) => new File([new Uint8Array(10)], name, { type: "audio/mpeg" });

describe("adding recordings", () => {
  it("lists them at once and transcribes them in the background, one at a time", async () => {
    const res = await ingestFiles("nb", [audio("L1.mp3"), audio("L2.mp3")]);
    expect(res.added.map((s) => s.content)).toEqual([RECORDING_PENDING, RECORDING_PENDING]);
    expect(sourceStatus("id-L2.mp3")).toEqual({ kind: "working", label: "Waiting to transcribe" });
    expect(recordingQueued("id-L1.mp3")).toBe(true);

    await tick();
    await tick();
    expect(runs.started).toEqual(["id-L1.mp3"]);
    expect(res.added[0].content).toBe("blob:rec.m4a");

    runs.finish.get("id-L1.mp3")!();
    await tick();
    await tick();
    expect(runs.started).toEqual(["id-L1.mp3", "id-L2.mp3"]);
    expect(runs.indexed).toEqual(["id-L1.mp3"]);

    runs.finish.get("id-L2.mp3")!();
    expect(await res.pending).toEqual([]);
    expect(runs.indexed).toEqual(["id-L1.mp3", "id-L2.mp3"]);
    await tick();
    expect(recordingQueued("id-L2.mp3")).toBe(false);
  });
});
