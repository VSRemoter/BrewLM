# BrewLM Sync server

A Cloudflare Worker that relays a user's library between their devices. Each
account (D1) owns one vault: a Durable Object holding the newest version of
every record; devices push changes and pull everything after their cursor.
Everything is end-to-end encrypted on the device (`src/lib/vaultCrypto.ts`):
the server sees hidden ids, ciphertext, sizes and timing — never content,
table names, or which file is which.

```
POST   /v1/auth/start                  { email } → { pendingId, code }   (emails a sign-in link)
GET    /v1/auth/verify?token=          confirm page; POST (its button) approves
POST   /v1/auth/poll                   { pendingId } → { status, session?, vault? }
DELETE /v1/auth/session
GET    /v1/me                          → plan, trial, storage used/limit
POST   /v1/billing/checkout            { plan, interval } or { plan: "topup" } → { url }   (Polar)
POST   /v1/billing/change              { plan, interval } → { when: "now"|"renewal" }
POST   /v1/billing/portal              → { url }
POST   /v1/billing/cancel              { resume? } → { ok }   (stop renewing, or undo that)
POST   /v1/billing/refund              { why? } → { result: "asked" }
POST   /v1/webhooks/polar              Standard Webhooks-signed subscription, order and dispute events

GET    /v1/ai/config                   public: which model does each job (src/aiConfig.ts)
POST   /v1/ai/openrouter/<endpoint>    AI plans: chat/completions, audio/speech, embeddings or images,
                                       forwarded to OpenRouter on the account's capped key (which
                                       never leaves the server); config models only
GET    /v1/ai/usage                    → { usedFraction, resetsAt, left: { chats, audioOverviews, … }, topupAdds, paused }

GET    /v1/admin/ai                    ADMIN_TOKEN: pause state, today's spend, credit left, limits
POST   /v1/admin/ai/pause              ADMIN_TOKEN: { paused, reason? }   BrewLM AI off/on for everyone
POST   /v1/admin/ai/block              ADMIN_TOKEN: { email, blocked, reason? }   … for one account

POST /v1/vaults/:vault/push            { device, changes: [{ key, hlc, payload }] }
GET  /v1/vaults/:vault/pull?since=<seq>&limit=<n>
GET  /v1/vaults/:vault/keys            → { envelope, version }
PUT  /v1/vaults/:vault/keys            { envelope, expectVersion }   (409 if stale)
PUT  /v1/vaults/:vault/links/:id       { sealed }   (one-time device link, 10 min)
GET  /v1/vaults/:vault/links/:id       → { sealed }   (deleted as it's read)
GET  /v1/vaults/:vault/links/:id/status → { pending }
DELETE /v1/vaults/:vault/links/:id
POST /v1/vaults/:vault/blobs/missing   { ids } → { missing }
PUT  /v1/vaults/:vault/blobs/:id       (raw bytes, up to 100 MB)
GET  /v1/vaults/:vault/blobs/:id

POST   /v1/shares                      shared notebook links (src/shares.ts): create, then
PUT    /v1/shares/:id/blobs/:blob      upload encrypted files and the snapshot
PUT    /v1/shares/:id/manifest?expect=<version>
GET    /v1/shares/:id[/manifest|/blobs/:blob]   public: anyone with the link
POST   /v1/shares/:id/report           public: { reason } → emailed to REPORT_EMAIL
POST   /v1/admin/shares/:id            ADMIN_TOKEN: { disabled } takes a link down
```

Shared links are encrypted with a key only the link carries (after `#`), so
the server can't read them either. They count against the owner's storage;
an hourly cron deletes expired and never-published ones, and a link pauses
30 days after its owner's plan ends.

Blobs live in R2: media files and records too big for the change log, whose
change then carries only a pointer. The key envelope holds the vault key
wrapped by the user's password (Argon2id) and by their recovery key; the
server stores it but can't open it. A device link is the vault key sealed with a one-time
secret that only the QR code carries, stored under an id derived from it.

Accounts: email sign-in links (the app polls while you confirm in the
browser; opening the link alone never signs in), a 14-day Sync trial (2 GB)
without a card, then Sync (10 GB) or Sync Latte (50 GB) through Polar, or AI
Tall (10 GB) and AI Latte (50 GB) with BrewLM AI included (no trial). In code
and env vars they're `sync`, `plus`, `pro` and `max`. Yearly costs ten months.
An account has one subscription:
`/v1/billing/change` switches it, upgrading now (Polar charges the prorated
difference first) and downgrading at renewal. Without a plan or
trial a vault is read-only (402 on uploads); uploads past the limit get 413.
The limit is checked inside the vault's Durable Object on every write, one
at a time, so parallel uploads can't share the same free space: an upload
counts in full from the moment it's let in, R2 stores exactly the bytes
counted, and any file found in R2 that isn't counted starts counting.
Records count their key and a fixed overhead too. Every pull, push, upload
and sweep returns `usedBytes`, so the app's storage figure is always current.

"Which files are missing?" looks each file up in R2, a billed read, so a vault
gets 200,000 lookups a day (`MAX_LOOKUPS_PER_DAY`, src/vault.ts). Past that the
vault's own list of stored files answers, so a long first upload never stops.

BrewLM AI (src/ai.ts): each AI Tall/AI Latte account gets a monthly allowance in
dollars of OpenRouter credit (src/aiConfig.ts), spent through an OpenRouter
key this server creates with that limit (src/openrouter.ts) and stores
encrypted. Each account's month starts on its own billing day (its Polar
renewal date; yearly plans renew AI monthly on that day), so the first month
is a whole one. A plan change adds or removes the difference for the rest of
the month, a lapsed plan's key is deleted, and every key is replaced when its
month ends. Spending is tracked per
account, so a new key only gets what's left. Top-ups (a one-time Polar
product) add credit that carries over while the plan lasts. The hourly cron
grants, revokes and rolls over; webhooks do it right away.

A renewal's month starts when its order is paid (`subscription_billing`); until
then the last month's leftover stays usable. While a payment has failed, AI
waits and sync goes on for a week. Requests in progress are counted per account
(src/aiSlots.ts), so many at once can't go far past what's left. The proxy takes
web search and the app's own functions, not OpenRouter's other tools or add-ons.

Requests go to the cheapest provider that's up, except where `AI_ROUTING`
(src/aiConfig.ts) says otherwise: it sets the web search engine and, per
model, a preferred provider or OpenRouter's half-price tier. A provider can be
cheap because it's broken (one ignored pictures altogether), so try a model
with real requests before switching to it.

Conflicts are last-writer-wins on each change's hybrid logical clock
(`<ms>:<counter>:<device>`), checked here and again on the device
(`src-tauri/src/sync.rs`). The desktop engine is `src/lib/sync.ts`.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # then set SYNC_DEV_TOKEN (and optional keys)
npx wrangler d1 migrations apply brewlm-sync --local   # account tables
npm run dev                      # http://127.0.0.1:8787, data in .wrangler/
npm test                         # runs in the Workers runtime (Miniflare)
npm run typecheck
```

No Cloudflare account is needed for any of this. Without `RESEND_API_KEY`
sign-in links are printed to this console. For billing in Polar's sandbox,
set `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET` and the `POLAR_PRODUCT_*`
ids. For BrewLM AI, set `OPENROUTER_MANAGEMENT_KEY` (a management key, with
an expiry date) and `AI_KEY_SECRET` (any long random string; never change it
once keys exist). After changing `wrangler.jsonc`, run `npm run types`.

To watch two copies of BrewLM sync on one machine, run the app with
`npm run tauri dev` and then `scripts/sync-dev-copy.sh a` and
`scripts/sync-dev-copy.sh b` from the repo root (shared dev token, no
account). To try accounts, run a copy without the token:
`BREWLM_PROFILE=d BREWLM_SYNC_URL=http://127.0.0.1:8787 src-tauri/target/debug/brewlm`.

The web app (`npm run dev:web`, http://localhost:1430) syncs when
`VITE_SYNC_URL` is set, e.g. in a git-ignored `.env.web.local` at the repo
root (`VITE_SYNC_TOKEN` and `VITE_SYNC_VAULT` work like the desktop dev
variables). `CORS_ORIGINS` lists the web origins the server answers; add
others to `.dev.vars` for local testing.

## Deploy (https://sync.brewlm.com)

One-time setup, from `sync-server/`:

```bash
npx wrangler login                                   # opens Cloudflare in the browser
npx wrangler r2 bucket create brewlm-sync-blobs
npx wrangler d1 create brewlm-sync                   # paste its database_id into wrangler.jsonc
npm run migrate:remote                               # account tables
npx wrangler secret put RESEND_API_KEY               # each prompts for the value
npx wrangler secret put POLAR_ACCESS_TOKEN
npx wrangler secret put POLAR_WEBHOOK_SECRET
npx wrangler secret put OPENROUTER_MANAGEMENT_KEY    # BrewLM AI
npx wrangler secret put AI_KEY_SECRET
npx wrangler secret put ADMIN_TOKEN                  # admin routes (pause, block, shared links)
npx wrangler secret put REPORT_EMAIL                 # where admin emails go
```

Set the `POLAR_PRODUCT_*` ids in `wrangler.jsonc` (they're public; an empty
one isn't for sale), then `npm run deploy`. Cloudflare attaches
`sync.brewlm.com` and its certificate. In Polar, add a webhook to
`https://sync.brewlm.com/v1/webhooks/polar` for the `subscription.*` events,
`order.paid`, `order.updated` and `order.refunded` (plan payments and AI
top-ups), and `dispute.created` and `dispute.updated`. The access token needs
the scopes `checkouts:write`, `customer_sessions:write`,
`subscriptions:write`, `orders:read` and `refunds:write` (the last two for
refunds). Never set
`SYNC_DEV_TOKEN` in production (the server ignores it there anyway).

Polar settings for BrewLM AI: no trial on the AI Tall and AI Latte products, and turn off plan changes
in the customer portal (the app changes plans through `/v1/billing/change`,
which charges upgrades before they apply). A refunded AI Tall or AI Latte payment
takes back that share of the month's remaining AI allowance (`order.refunded`);
to stop AI in later months too, revoke the subscription (Polar does when it
refunds to head off a chargeback).

### Refunds, cancelling and disputes (src/refunds.ts, src/disputes.ts)

- **Cancel** (Settings → Sync) stops the plan renewing; it stays until the
  period ends, and can be undone until then.
- **Refund**: every request is emailed to you with a suggested amount, their
  optional "What went wrong?" answer, and a link to a review page
  (src/refundReview.ts). Approving there refunds the amount in Polar, ends the
  plan and emails them, with a note from you if you add one; declining emails
  them your reason. The link works for 30 days and decides once; opening it
  changes nothing. If ending a refunded plan fails, the hourly cron retries. A
  refund made in Polar itself doesn't end the plan: cancel that there too.
- **Dispute**: the first webhook of a dispute turns off the account's AI,
  stops it buying or changing plans, and stops its plan renewing. You're
  emailed at each change of status with the deadline and the account's
  history for evidence. Unblock it with the block route (`"blocked":false`);
  that sticks, even if the same dispute changes again.

### Stopping Sync and shared links in an emergency

R2 and Durable Objects have no spending cap of their own. If storage or
request costs ever run away, `npx wrangler secret put SYNC_PAUSED` (value 1)
stops them within seconds, without a deploy: every vault, shared-link,
page-fetch and sign-in-start request answers 503 ("paused") before it reaches
D1, a Durable Object or R2. Devices keep their libraries and retry on their
own; shared links show as unavailable. Signed-in accounts, billing, webhooks,
BrewLM AI and the hourly clean-ups (which only delete) keep running.
`npx wrangler secret delete SYNC_PAUSED` resumes.

#### What one bug can cost: the cost meter (src/meter.ts)

Every billable call the server makes goes through a meter that prices it as
Cloudflare bills it: rows each D1 and vault query reads and writes (as
reported by Cloudflare), R2 calls by class, vault requests and their running
time. Requests and cron jobs only ever see the metered bindings, and a
metered binding used outside a meter refuses (fail closed). A call that would
pass its budget is stopped before it reaches Cloudflare:

- one request: `COST_REQUEST_USD` ($0.02);
- one account's UTC day: `COST_DAY_PAID_USD` ($0.50, doubled in a paid
  plan's first week), `COST_DAY_TRIAL_USD` ($0.25), `COST_DAY_NONE_USD`
  ($0.10). Past it the account is paused until midnight UTC. A big first sync
  costs well under this;
- everyone viewing one account's shared links: `COST_DAY_SHARE_USD` ($0.25),
  apart from the owner's own day, so a flood of views can't stop their sync;
- callers with no account (sign-in, wrong tokens): `COST_DAY_ANON_USD` ($3);
- the cron jobs: `COST_DAY_CRON_USD` ($5), and `COST_TASK_USD` per run (the
  two guards always run).

So the most one account can cost in a month is about $18 on a paid plan,
$3.50 on a trial and $3 without a plan, whatever a bug or a script does. Days
are kept in `request_days.cost` (billionths of a dollar). `COST_ENFORCE` "0"
records without refusing. Not metered: Worker CPU time (tiny) and requests
that never reach the code (the firewall and the kill switch, below).

The sync guard (src/syncGuard.ts) watches everyone together. Every 10 minutes
it adds up what the meter saw today: past `SYNC_ALERT_COST_USD` ($5) it emails
REPORT_EMAIL, past `SYNC_CEILING_COST_USD` ($20) it pauses the same routes as
SYNC_PAUSED until midnight UTC. It does the same for request counts
(`SYNC_ALERT_REQUESTS`, `SYNC_CEILING_REQUESTS`), stops new sign-ups for the
day past `SYNC_PAUSE_NEW_ACCOUNTS` new accounts in an hour (existing accounts
still sign in), and emails when sign-in emails or uploads to shared links
pass their `SYNC_ALERT_*` var. Each email goes out once a day.

    GET  /v1/admin/sync          → { paused, signupsPaused, today, limits }   (ADMIN_TOKEN)
    POST /v1/admin/sync/pause    { "paused": true|false, "reason"? }  or  { "signups": true|false }

A free trial is given once per inbox (Gmail dots and `+tags` don't make a new
one) and gets no first-week allowance. Sign-in emails are limited per
address and per network (IPv6 /64), by the hour and the day, and in total for
addresses without an account (src/auth.ts).

#### The kill switch (killswitch/)

A separate Worker, `brewlm-killswitch`, that shares no code with this one.
Every 10 minutes it reads the whole account's usage today from Cloudflare's
own analytics and prices it at list price (included amounts ignored): past
`ALERT_USD` ($5) it emails; past `KILL_USD` ($25) it adds a firewall rule
blocking every request to sync.brewlm.com before the Worker runs, until you
lift it. A Cloudflare billing notification sent to its `/webhook` blocks at
once. It catches what the meter can't: a bug in the meter itself, or a flood
of requests that never reach the code.

    npx wrangler deploy -c killswitch/wrangler.jsonc
    npx wrangler secret put CF_API_TOKEN -c killswitch/wrangler.jsonc       # see below
    npx wrangler secret put KILLSWITCH_TOKEN -c killswitch/wrangler.jsonc   # killswitch/.killswitch-token
    npx wrangler secret put RESEND_API_KEY -c killswitch/wrangler.jsonc
    npx wrangler secret put REPORT_EMAIL -c killswitch/wrangler.jsonc

`CF_API_TOKEN`: a custom API token with Account → Account Analytics → Read,
Zone → Zone → Read and Zone → Zone WAF → Edit (zone brewlm.com). Admin:
`GET /status`, `POST /block`, `POST /unblock` on its workers.dev address with
`authorization: Bearer $KILLSWITCH_TOKEN`; or delete the `brewlm-killswitch`
rule under brewlm.com → Security → WAF → Custom rules.

### Protecting BrewLM AI (src/aiGuard.ts)

Every subscriber's spending is capped by their key. On top of that:

- **Spend watch, every 10 minutes:** today's whole OpenRouter spend (UTC).
  At `AI_DAILY_ALERT_USD` you get an email; at `AI_DAILY_CEILING_USD`
  BrewLM AI pauses for everyone until midnight UTC (resume sooner with the
  pause route); below `AI_LOW_BALANCE_USD` of OpenRouter credit you get a
  warning. Set the three in `wrangler.jsonc`.
- **Daily summary**, shortly after midnight UTC: the day's spend, credit
  left, subscribers, top-ups, who used the most, and anyone who used half a
  month's allowance or more in a day.
- **Pause** (the kill switch): `POST /v1/admin/ai/pause {"paused":true}`.
  Spending stops at once, since the keys never leave the server. If the
  server itself is in trouble, `npx wrangler secret put AI_PAUSED` (value 1)
  pauses without a deploy; `npx wrangler secret delete AI_PAUSED` resumes.
- **Block** one account: `POST /v1/admin/ai/block {"email":"…","blocked":true,"reason":"…"}`.
- **Sign-ups:** throwaway inboxes can't start accounts (src/disposable.ts).
  For Cloudflare Turnstile on the sign-in confirm page, create a widget for
  `sync.brewlm.com` (and `127.0.0.1` for local testing) in the Cloudflare
  dashboard, put its site key in `TURNSTILE_SITE_KEY` and
  `npx wrangler secret put TURNSTILE_SECRET`. The server checks each answer
  with Cloudflare (action `signin`, hostname from `PUBLIC_URL`).

All admin emails go to `REPORT_EMAIL` through Resend (printed to the console
without `RESEND_API_KEY`). Admin calls look like
`curl -X POST https://sync.brewlm.com/v1/admin/ai/pause -H "authorization: Bearer $ADMIN_TOKEN" -d '{"paused":true}'`.

Production uses live Polar (`api.polar.sh`) and the live products in
`wrangler.jsonc`; `.dev.vars` points local development at Polar's sandbox.
To test a purchase in production without paying, use a 100%-off discount code.
After a schema change, `npm run migrate:remote` before `npm run deploy`.

## Status

Milestones 2a–2f: end-to-end encrypted records and media, device linking by
one-time code, accounts with email sign-in, a 14-day trial, Polar plans,
storage limits, and the production setup above. Release builds of the app
sync with https://sync.brewlm.com: uploads go out within seconds, other
devices' changes are fetched every 30 s and when the window regains focus.
The web app (milestone 3b) uses the same API from the browser: CORS allows
https://app.brewlm.com. Since 3d it also asks `POST /v1/fetch` to read web
pages and YouTube transcripts it can't read itself (src/fetch.ts: public
http(s) addresses only, 25 MB, 120 an hour per account). Files nothing
points to any more are deleted when an up-to-date device sends the list of
files it uses (`blobs/sweep`), right after a delete and every few hours.
Still to come: live updates (WebSocket).

## License

This server is released under the GNU Affero General Public License v3.0
(AGPL-3.0-only); see `LICENSE`. If you run a modified copy where others can
reach it over a network, you must offer them its source. The rest of BrewLM
(the apps and the sync client) is under the same license; see the root
`LICENSE`.
