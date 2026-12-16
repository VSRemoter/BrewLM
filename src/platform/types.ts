/**
 * What BrewLM needs from the place it runs. Two builds implement it:
 *
 * - desktop.ts — the Tauri app: SQLite through plugin-sql, media files and
 *   sync writes in Rust, native dialogs, CORS-free HTTP.
 * - web.ts — a browser (app.brewlm.com): SQLite compiled to WebAssembly in a
 *   worker, stored in the origin-private file system; media in Cache Storage
 *   served by a service worker; downloads and file inputs instead of dialogs.
 *
 * The build picks one through the `@platform-impl` alias (vite.config.ts), so
 * neither build ships the other's code. Everything else imports `platform`
 * from "./index".
 */

export interface SqlResult {
  rowsAffected: number;
  lastInsertId?: number;
}

/** plugin-sql's interface; `$1`, `$2`… bind to `bind[0]`, `bind[1]`… */
export interface SqlDb {
  execute(sql: string, bind?: unknown[]): Promise<SqlResult>;
  select<T>(sql: string, bind?: unknown[]): Promise<T>;
  close(): Promise<unknown>;
}

/** `fetch` options; `connectTimeout` (ms) is honoured where the platform can. */
export interface HttpInit extends RequestInit {
  connectTimeout?: number;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface PickedFile {
  name: string;
  /** The file's size on disk, in bytes. */
  size: number;
  /** Empty when the file is over the pick's `maxBytes` (it isn't read at all). */
  bytes: Uint8Array;
}

/** A change pulled from the sync server, decrypted (see lib/sync.ts). */
export interface RemoteChange {
  tbl: string;
  row_id: string;
  hlc: string;
  deleted: boolean;
  row?: Record<string, unknown> | null;
}

/** A pushed outbox entry: `hlc` null means the server held a newer version. */
export interface PushedChange {
  tbl: string;
  row_id: string;
  changed_at: number;
  hlc: string | null;
}

export interface SyncServerConfig {
  url: string;
  token?: string | null;
  vault?: string;
  password?: string | null;
}

export interface Platform {
  kind: "desktop" | "web";
  /** Resolves once the platform can serve the app (the web build's service worker). */
  ready(): Promise<void>;

  openDb(): Promise<SqlDb>;
  fetch(url: string, init?: HttpInit): Promise<Response>;
  openUrl(url: string): Promise<void>;
  appVersion(): Promise<string>;
  /** Desktop: swaps the Dock/taskbar icon while the app runs (PNG bytes). Web: the tab's icon. */
  setAppIcon(png: Uint8Array): Promise<void>;

  /** Save dialog (desktop) or a download (web). Resolves to where it went, or null if cancelled. */
  saveFile(opts: { defaultName: string; filters?: FileFilter[]; data: Uint8Array | string }): Promise<string | null>;
  /** `maxBytes`: a bigger file comes back unread (`bytes` empty, `size` set), so it never fills memory. */
  pickFile(opts: { filters?: FileFilter[]; maxBytes?: number }): Promise<PickedFile | null>;

  /** Small per-install values kept outside the database (device id, vault key). */
  kv: {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };

  /** Content-addressed media files; names are `<sha256>.<ext>` (see lib/blobs.ts). */
  blobs: {
    put(bytes: Uint8Array, ext: string): Promise<string>;
    /** A URL <img>/<audio>/fetch can load. */
    url(name: string): string;
    missing(names: string[]): Promise<string[]>;
    gc(keep: string[], graceMs: number): Promise<{ removed: number; freed_bytes: number }>;
    /**
     * Web only: called when a file is opened that this device doesn't have;
     * `fetch` downloads it (Sync) and resolves true once it's stored.
     */
    onMissing?(fetch: (name: string) => Promise<boolean>): void;
  };

  sync: {
    /** Write pulled changes in one transaction with change tracking silenced. */
    apply(deviceId: string, changes: RemoteChange[]): Promise<{ applied: number[] }>;
    markPushed(pushed: PushedChange[]): Promise<void>;
    config(): Promise<SyncServerConfig | null>;
    log(line: string): void;
  };

  /**
   * The frame AI-built interactive pages run in (lib/interactive.ts): served
   * with a no-network policy of its own, since a srcdoc frame would inherit
   * the app's, which (rightly) blocks the pages' inline scripts.
   */
  sandboxUrl(): string;

  /**
   * Desktop only: wait for the browser to come back from a provider's sign-in
   * page (oauth.rs). Resolves to the callback address to give the provider and
   * a promise of the code; `cancel` stops waiting (the code never arrives).
   */
  oauth?(state: string): Promise<{ callbackUrl: string; code: Promise<string>; cancel(): void }>;

  /** Desktop only: commands from the app's menu bar (e.g. "close-tab"). Returns an unsubscribe. */
  onMenu?(handler: (command: string) => void): () => void;
}
