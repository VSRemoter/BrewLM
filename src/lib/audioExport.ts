/**
 * Save a recording source's audio as a file (Sources list → download icon),
 * to share with someone or keep elsewhere: the compressed speech copy every
 * kept recording has, and the original when Settings → Keep original audio
 * kept one on this device.
 */
import { isMediaValue, mediaBytes, mediaExt } from "./blobs";
import { getSourceOriginal } from "./db";
import { platform } from "../platform";
import type { Source } from "./types";

export interface AudioFile {
  kind: "original" | "compressed";
  /** brewblob: reference or data URL. */
  ref: string;
  /** Suggested file name. */
  name: string;
  bytes?: number;
}

/** "Week 4 lecture.m4a" from a source title and an extension. */
function fileName(title: string, ext: string): string {
  const stem = title.trim().replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[/\\:*?"<>|]+/g, "-") || "Recording";
  return `${stem}.${ext}`;
}

/** The audio files this source can be saved as: the original first when there is one. */
export async function audioFilesOf(src: Source): Promise<AudioFile[]> {
  const out: AudioFile[] = [];
  const original = await getSourceOriginal(src.id).catch(() => null);
  if (original) out.push({ kind: "original", ref: original.ref, name: original.name, bytes: original.bytes });
  if (src.type === "audio" && isMediaValue(src.content)) {
    out.push({ kind: "compressed", ref: src.content, name: fileName(src.title, mediaExt(src.content)) });
  }
  return out;
}

/** Ask where to save it, then write it. Resolves with the path, or null when cancelled. */
export async function saveAudioFile(f: AudioFile): Promise<string | null> {
  const bytes = await mediaBytes(f.ref);
  const ext = /\.([a-z0-9]{1,5})$/i.exec(f.name)?.[1] ?? mediaExt(f.ref);
  return platform.saveFile({ defaultName: f.name, filters: [{ name: "Audio", extensions: [ext] }], data: bytes });
}

/** "48 MB" */
export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
