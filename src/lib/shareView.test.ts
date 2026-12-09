// Opening a shared link whose manifest is a zip bomb.
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";

let manifest: Uint8Array;
const writeSharedSnapshot = vi.hoisted(() => vi.fn());
vi.mock("../platform", () => ({
  platform: { fetch: async () => new Response(manifest as BodyInit, { headers: { "x-share-version": "1" } }) },
}));
vi.mock("./sync", () => ({ shareServer: () => null, syncServerUrl: async () => "https://sync.test" }));
vi.mock("./db", () => ({ getDb: async () => ({}) }));
vi.mock("./share", async (orig) => ({ ...(await orig<typeof import("./share")>()), writeSharedSnapshot }));

import { MANIFEST_ID, shareKeys } from "./shareLinks";
import { openSharedLink } from "./shareView";
import { encryptBlob } from "./vaultCrypto";

const secret = new Uint8Array(32).fill(7);
const seal = async (gz: Uint8Array) => encryptBlob(await shareKeys(secret), MANIFEST_ID, gz);

it("refuses a tiny manifest that unpacks past the limit, and saves nothing", async () => {
  manifest = await seal(gzipSync(Buffer.alloc(2 * 1024 ** 3 - 1, 32)));
  expect(manifest.length).toBeLessThan(4 * 1024 * 1024);
  await expect(openSharedLink("a".repeat(32), secret)).rejects.toThrow(/too big to open/);
  expect(writeSharedSnapshot).not.toHaveBeenCalled();
}, 60_000);

it("still blames the key when the link can't be decrypted", async () => {
  manifest = await seal(gzipSync("{}"));
  await expect(openSharedLink("a".repeat(32), new Uint8Array(32).fill(8))).rejects.toThrow(/key doesn't open it/);
});
