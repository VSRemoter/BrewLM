/**
 * The cost meter: every billable call the server makes, priced as Cloudflare
 * bills it, and stopped once it passes a budget. It sits under all the code,
 * not in the features, so a route written with a bug in it is still metered.
 *
 * - D1 (`env.DB`) and each vault's own database report the rows every query
 *   read and wrote, which is exactly what Cloudflare bills.
 * - R2 (`env.BLOBS`) is priced per call by its billing class.
 * - A vault call (`env.VAULT`) runs under a meter inside the Durable Object
 *   and brings its cost back, with the object's request and running time.
 *
 * Each request and each cron task runs under one Meter (`runMetered`). Its
 * budget starts as the per-request ceiling; once the caller's account is
 * known (limits.ts), it drops to whatever is left of the account's day. A
 * billable call made past the budget throws OverBudget before it reaches
 * Cloudflare. A metered binding used outside any meter throws too: fail closed.
 *
 * Exact where Cloudflare reports exact figures (rows, R2 calls). Estimated:
 * Durable Object running time (wall time, which only moves on I/O). Not
 * metered: Worker CPU time (about $0.00000002 a millisecond) and requests
 * that never reach this code (those are what the firewall and the kill switch
 * stop; killswitch/).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Vault } from "./vault";

/** Cloudflare's prices, in billionths of a dollar ("nano-dollars"). */
export const PRICE = {
  /** D1 and Durable Object SQL: $0.001 per million rows read. */
  rowRead: 1,
  /** $1.00 per million rows written (each index a row is in counts too). */
  rowWritten: 1_000,
  /** R2 Class A (put, list, multipart): $4.50 per million. */
  r2ClassA: 4_500,
  /** R2 Class B (get, head): $0.36 per million. Deletes are free. */
  r2ClassB: 360,
  /** Workers: $0.30 per million requests. */
  workerRequest: 300,
  /** Durable Objects: $0.15 per million requests. */
  doRequest: 150,
  /** Durable Object running time: $12.50 per million GB-seconds, at 128 MB. */
  doMs: 1.5625,
} as const;

export const NANO_PER_USD = 1e9;
export const toNano = (usd: number) => Math.round(usd * NANO_PER_USD);
export const toUsd = (nano: number) => nano / NANO_PER_USD;

/** A billable call refused because its meter's budget is used up. */
export class OverBudget extends Error {
  constructor(readonly scope: string) {
    super(`over budget: ${scope}`);
    this.name = "OverBudget";
  }
}

type Cursor = { readonly rowsRead: number; readonly rowsWritten: number };
/** Cursors still being read: a query's rows are only all counted once it's read through. */
const OPEN_CURSORS = 8;

export class Meter {
  /** Spent so far, settled (nano-dollars). */
  private settled = 0;
  private cursors: Cursor[] = [];
  /** Whose day this is charged to: an account id, or null (no account). */
  account: string | null = null;
  constructor(
    /** What this meter may spend in all (nano-dollars). */
    public limit: number,
    readonly label = "request"
  ) {}

  charge(nano: number): void {
    this.settled += nano;
  }

  /** A Durable Object SQL cursor: its rows count as they're read. */
  track(c: Cursor): void {
    this.cursors.push(c);
    // Older cursors were read through when the next query ran (the code reads
    // each result before the next query); fold them in.
    while (this.cursors.length > OPEN_CURSORS) this.fold(this.cursors.shift()!);
  }

  private fold(c: Cursor): void {
    this.settled += c.rowsRead * PRICE.rowRead + c.rowsWritten * PRICE.rowWritten;
  }

  /** Everything spent, open cursors included. */
  spent(): number {
    let n = this.settled;
    for (const c of this.cursors) n += c.rowsRead * PRICE.rowRead + c.rowsWritten * PRICE.rowWritten;
    return n;
  }

  /** Settle every cursor (the call is over) and return the total. */
  close(): number {
    for (const c of this.cursors) this.fold(c);
    this.cursors = [];
    return this.settled;
  }

  left(): number {
    return Math.max(0, this.limit - this.spent());
  }

  /** Throws when the budget is used up: called before every billable call. */
  check(): void {
    if (this.spent() >= this.limit) throw new OverBudget(`${this.label}${this.account ? ` (${this.account})` : ""}`);
  }
}

const store = new AsyncLocalStorage<Meter>();

/** The meter of the request or task running now, if any. */
export const currentMeter = (): Meter | undefined => store.getStore();

/** Run `fn` (and everything it starts, background work included) under `meter`. */
export const runMetered = <T>(meter: Meter, fn: () => T): T => store.run(meter, fn);

function mustMeter(): Meter {
  const m = store.getStore();
  if (!m) throw new OverBudget("no meter (a billable call outside a request or task)");
  return m;
}

/** Charge `nano` for a call about to be made, if the budget allows it. */
function pay(nano: number, strict: boolean): void {
  const m = strict ? mustMeter() : store.getStore();
  if (!m) return;
  m.check();
  m.charge(nano);
}

// ---------------------------------------------------------------------------
// D1

type Meta = { rows_read?: number; rows_written?: number };
const chargeMeta = (meta: Meta | undefined) =>
  mustMeter().charge((meta?.rows_read ?? 0) * PRICE.rowRead + (meta?.rows_written ?? 0) * PRICE.rowWritten);

/** A prepared statement whose every run is metered. */
class MeteredStatement {
  constructor(readonly inner: D1PreparedStatement) {}
  bind(...values: unknown[]): MeteredStatement {
    return new MeteredStatement(this.inner.bind(...values));
  }
  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    mustMeter().check();
    const r = await this.inner.all<T>();
    chargeMeta(r.meta);
    return r;
  }
  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    mustMeter().check();
    const r = await this.inner.run<T>();
    chargeMeta(r.meta);
    return r;
  }
  /** As D1's first(), through all(): first() reports no rows read or written. */
  async first<T = unknown>(column?: string): Promise<T | null> {
    const r = await this.all<Record<string, unknown>>();
    const row = r.results[0];
    if (!row) return null;
    return (column === undefined ? row : (row[column] ?? null)) as T;
  }
  raw(): never {
    throw new Error("raw() isn't metered; use all()");
  }
}

export function meteredD1(db: D1Database): D1Database {
  const out = {
    prepare: (query: string) => new MeteredStatement(db.prepare(query)),
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      mustMeter().check();
      const inner = statements.map((s) => {
        if (!(s instanceof MeteredStatement)) throw new Error("batch() takes metered statements only");
        return s.inner;
      });
      const results = await db.batch<T>(inner);
      for (const r of results) chargeMeta(r.meta);
      return results;
    },
    exec(): never {
      throw new Error("exec() isn't metered; use prepare()");
    },
    dump(): never {
      throw new Error("dump() isn't metered");
    },
    withSession(): never {
      throw new Error("withSession() isn't metered");
    },
  };
  return out as unknown as D1Database;
}

// ---------------------------------------------------------------------------
// R2

/** `strict`: refuse calls made outside any meter (the Worker). The vault passes false for its tests' direct calls. */
export function meteredR2(bucket: R2Bucket, strict = true): R2Bucket {
  const out = {
    head: (key: string) => (pay(PRICE.r2ClassB, strict), bucket.head(key)),
    get: (key: string, options?: R2GetOptions) => (pay(PRICE.r2ClassB, strict), bucket.get(key, options)),
    put: (key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) =>
      (pay(PRICE.r2ClassA, strict), bucket.put(key, value, options)),
    list: (options?: R2ListOptions) => (pay(PRICE.r2ClassA, strict), bucket.list(options)),
    // Free, but still only inside a budget: a loop of them is still a loop.
    delete: (keys: string | string[]) => (pay(0, strict), bucket.delete(keys)),
    createMultipartUpload(): never {
      throw new Error("multipart uploads aren't metered");
    },
    resumeMultipartUpload(): never {
      throw new Error("multipart uploads aren't metered");
    },
  };
  return out as unknown as R2Bucket;
}

// ---------------------------------------------------------------------------
// Vaults (Durable Objects)

/** The vault methods the Worker may call; each runs under the caller's meter (Vault.metered). */
export const VAULT_METHODS = new Set([
  "putLink",
  "takeLink",
  "linkPending",
  "cancelLink",
  "getKeys",
  "putKeys",
  "usage",
  "fileCount",
  "reserveBlob",
  "commitBlob",
  "abortBlob",
  "adoptBlob",
  "sweep",
  "sizes",
  "checkFiles",
  "wipe",
  "push",
  "pull",
]);

export type MeteredResult = { value?: unknown; error?: string; over?: boolean; cost: number };

export function meteredVaults(ns: DurableObjectNamespace<Vault>): DurableObjectNamespace<Vault> {
  const stubFor = (id: DurableObjectId) => {
    const stub = ns.get(id);
    return new Proxy(
      {},
      {
        get(_, name) {
          if (typeof name !== "string" || !VAULT_METHODS.has(name)) return undefined;
          return async (...args: unknown[]) => {
            const m = mustMeter();
            m.check();
            m.charge(PRICE.doRequest);
            const res = (await stub.metered(name, args, m.left())) as MeteredResult;
            m.charge(res.cost);
            if (res.over) throw new OverBudget(`${m.label}${m.account ? ` (${m.account})` : ""} in its vault`);
            if (res.error !== undefined) throw new Error(res.error);
            return res.value;
          };
        },
      }
    );
  };
  const out = {
    idFromName: (name: string) => ns.idFromName(name),
    idFromString: (id: string) => ns.idFromString(id),
    get: (id: DurableObjectId) => stubFor(id),
    newUniqueId(): never {
      throw new Error("not used");
    },
    getByName: (name: string) => stubFor(ns.idFromName(name)),
    jurisdiction(): never {
      throw new Error("not used");
    },
  };
  return out as unknown as DurableObjectNamespace<Vault>;
}

/** The environment the server's code runs with: every billable binding metered. */
export function meteredEnv(env: Env): Env {
  return { ...env, DB: meteredD1(env.DB), BLOBS: meteredR2(env.BLOBS), VAULT: meteredVaults(env.VAULT) };
}
