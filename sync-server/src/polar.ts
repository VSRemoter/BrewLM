/** Calls to Polar's API, with the server's access token (billing.ts, refunds.ts). */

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
    headers: { authorization: `Bearer ${env.POLAR_ACCESS_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new PolarError(res.status, `Polar HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}
