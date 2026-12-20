/** Calls to Polar's API, with the server's access token (billing.ts, refunds.ts). */

/**
 * Polar's API version, sent with every request. Without it Polar uses its
 * Current version, which changes every quarter (January, April, July, October).
 * 2026-10 is removed at the April 2027 release: before then, read
 * https://polar.sh/docs/changelog/api.md, raise this, and move the webhook
 * endpoint (Polar dashboard → Settings → Webhooks) to the same version.
 */
export const POLAR_VERSION = "2026-10";

export class PolarError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export async function polar(env: Env, path: string, body?: unknown, method = "POST"): Promise<Record<string, unknown>> {
  if (!env.POLAR_ACCESS_TOKEN) throw new PolarError(503, "billing isn't configured on this server");
  const res = await fetch(`${env.POLAR_API_URL.replace(/\/$/, "")}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.POLAR_ACCESS_TOKEN}`, "content-type": "application/json", "polar-version": POLAR_VERSION },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new PolarError(res.status, `Polar HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}
