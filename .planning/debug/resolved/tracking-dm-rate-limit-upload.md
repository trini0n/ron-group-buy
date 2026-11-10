---
status: resolved
trigger: "DATA_START\nUsers are reporting that they're sometimes not getting their tracking # DM'd to them by the Discord bot, however the same Discord bot that's used for the same purpose on other sites (using a Cloudflare worker) have no problem. Can we check to make sure that the tracking # DM after tracking upload is not being rate limited and properly implemented?\nDATA_END"
created: 2026-11-09T19:56:45-08:00
updated: 2026-11-09T22:26:30-08:00
---

## Current Focus

hypothesis: CONFIRMED & FIXED — Implemented Discord API rate-limit retry/backoff + proactive bucket pacing + DM channel caching, NotificationService batch caching, and sequential awaiting of notification sends in bulk-tracking and single-order endpoints.
test: Ran unit tests (`vitest run src/lib/server/notifications/__tests__/discord-notifications.test.ts src/routes/api/admin/orders/__tests__/admin-orders.test.ts` — 18/18 passed) and `npm run check` (`svelte-check` — 0 errors).
expecting: All tracking CSV uploads now pace and retry Discord DMs reliably before the serverless handler returns.
next_action: Await human verification in real workflow/environment.

```yaml
reasoning_checkpoint:
  hypothesis: "Bulk tracking upload drops Discord DMs intermittently because (1) bulk-tracking/+server.ts invokes notificationService.send() as unawaited fire-and-forget inside the loop and returns the HTTP response immediately, causing both concurrent burst requests against Discord's shared POST /users/@me/channels bucket and premature serverless termination on Vercel before promises finish; and (2) discord.ts does not retry on HTTP 429 (createDMChannel returns null immediately on 429, and sendMessage returns { success: false } without sleeping for Retry-After)."
  confirming_evidence:
    - "src/routes/api/admin/orders/bulk-tracking/+server.ts:132-150 called notificationService.send(...).catch(...) without await inside for (const entry of entries), then immediately returned json(...) at line 159."
    - "svelte.config.js:8-11 configures @sveltejs/adapter-vercel with runtime: 'nodejs22.x', where background promises not awaited before returning the response are frozen/terminated once the response completes."
    - "src/lib/server/notifications/discord.ts:30-53 (createDMChannel) posted to /users/@me/channels for every DM and on !response.ok (including 429) logged an error and returned null with no Retry-After wait or retry."
    - "src/lib/server/notifications/discord.ts:89-95 (sendMessage) detected response.status === 429 and read Retry-After, but immediately returned { success: false, error: 'Rate limited...' } instead of sleeping and retrying."
    - "src/lib/server/notifications/service.ts:176-238 (NotificationService.send) performed 5 sequential Supabase queries before calling sendDiscordDM (getUser, getUserPreferences, getOrderGroupBuyName [2 queries], getTemplate, recordNotification), meaning unawaited sends in bulk-tracking launched dozens of concurrent DB + Discord requests that raced against response return and hit Discord's /users/@me/channels rate limit simultaneously."
  falsification_test: "If notificationService.send() were awaited sequentially with 429 retry-after backoff and channel caching/throttling, or if discord.ts already retried 429 responses, this hypothesis would be disproven."
  fix_rationale: "Awaiting notifications sequentially before the handler returns prevents Vercel from freezing in-flight promises and prevents concurrent bursts against POST /users/@me/channels; adding Retry-After retry logic with backoff, proactive X-RateLimit-Remaining pacing, and DM channel caching in discord.ts ensures any 429 from Discord is respected and retried rather than permanently dropped; caching templates and group buy names in NotificationService eliminates N+1 database queries during bulk uploads."
  blind_spots: "Very large CSV uploads (e.g. hundreds of orders in a single paste) are bounded by Vercel's function maxDuration if every order triggers a slow retry."
  candidate_causes:
    - "code: Unawaited fire-and-forget notificationService.send() in bulk-tracking/+server.ts and single-order endpoints, plus missing 429 retry loop in discord.ts"
    - "environment: Vercel serverless runtime (@sveltejs/adapter-vercel) freezes/terminates unawaited promises after HTTP response return, unlike long-lived servers or properly awaited Cloudflare Worker queues"
  and_gate: "yes — Both the unawaited fire-and-forget loop in bulk-tracking/+server.ts (causing concurrent bursts + serverless freeze on return) AND the lack of 429 Retry-After retry logic in discord.ts combine to cause intermittent dropped DMs during bulk tracking CSV uploads."
```

## Symptoms

DATA_START
- **Expected behavior:** Every matched order in a tracking CSV upload receives a Discord DM with their tracking number
- **Actual behavior:** Some users do not receive the Discord DM (intermittent misses during bulk upload), while others in the same batch do
- **Error messages:** Unknown / no visible error on the admin UI, or haven't checked server logs yet
- **Timeline:** Ongoing issue noticed recently during tracking uploads; same bot works fine on other sites (using a Cloudflare worker)
- **Reproduction:** Admin uploads a tracking CSV in the Group Buy admin panel with multiple orders
DATA_END

## Evidence

- timestamp: 2026-11-09T19:58:39-08:00
  checked: `src/routes/api/admin/orders/bulk-tracking/+server.ts` (lines 53-159)
  found: Inside `for (const entry of entries)`, after updating the order and inserting `order_status_history`, lines 132-150 called `notificationService.send({...}).catch(...)` WITHOUT `await` ("// Send tracking notification (fire and forget)"). Immediately after the loop finished the DB updates, line 159 returned `json({ success: true, updated, skipped, failed, results })`.
  implication: All `notificationService.send()` calls for the entire CSV batch ran concurrently in an unthrottled burst, AND the HTTP response returned while the notification promises were still in flight.

- timestamp: 2026-11-09T19:58:48-08:00
  checked: `svelte.config.js` (lines 1-19) & `package.json`
  found: The app uses `@sveltejs/adapter-vercel` with `runtime: 'nodejs22.x'`. Also checked `src/routes/api/admin/orders/[id]/+server.ts` (line 89) and `src/routes/api/admin/orders/[id]/status/+server.ts` (line 104), which also used unawaited fire-and-forget `notificationService.send()`, whereas `src/routes/api/admin/orders/bulk-status/+server.ts` (line 87) `await`ed `notificationService.send()` sequentially inside the loop.
  implication: On Vercel serverless functions, once `return json(...)` is executed, the Node.js execution context is frozen/terminated immediately after sending the HTTP response. Any `notificationService.send()` promise that was still awaiting its 5 pre-send Supabase queries or 2 Discord HTTP calls got abruptly terminated before the Discord DM was sent.

- timestamp: 2026-11-09T19:58:39-08:00
  checked: `src/lib/server/notifications/discord.ts` (lines 30-106)
  found: Every `sendDiscordDM()` call made two sequential HTTP requests to Discord API v10:
    1. `createDMChannel` (`POST /users/@me/channels`): If `!response.ok` (including HTTP `429 Too Many Requests`), it logged `'Failed to create DM channel'` and immediately returned `null` (lines 41-45) with zero retry or `Retry-After` handling.
    2. `sendMessage` (`POST /channels/${channelId}/messages`): If `response.status === 429` (lines 89-95), it read `response.headers.get('Retry-After')` and immediately returned `{ success: false, error: 'Rate limited. Retry after ...' }` without waiting or retrying.
  implication: When multiple orders were processed in a bulk upload, firing `createDMChannel` (`POST /users/@me/channels`) concurrently hit Discord's shared route rate-limit bucket for DM channel creation (as well as global/message rate limits). Any request that received a `429` immediately failed and was never retried.

- timestamp: 2026-11-09T19:58:57-08:00
  checked: `src/lib/server/notifications/service.ts` (lines 176-238)
  found: For every single call to `NotificationService.send()`, it performed 5 sequential Supabase queries BEFORE calling `sendDiscordDM` (`getUser`, `getUserPreferences`, `getOrderGroupBuyName` [2 queries to `orders` and `group_buy_config`], `getTemplate` [queries `notification_templates`], and `recordNotification` [inserts into `notifications`]), plus 1 update to `notifications` after `sendDiscordDM`.
  implication: Each notification took 6 DB round-trips + 2 Discord API calls. When fired without `await` in `bulk-tracking`, all of them raced in parallel and most were still executing their DB queries when `bulk-tracking` returned the HTTP response.

- timestamp: 2026-11-09T22:06:20-08:00
  checked: Unit tests (`src/lib/server/notifications/__tests__/discord-notifications.test.ts` and `src/routes/api/admin/orders/__tests__/admin-orders.test.ts`) and `npm run check` (`svelte-check`)
  found: All 18 tests across both test suites passed, verifying 429 retry/backoff on `createDMChannel` and `sendMessage`, DM channel caching, `NotificationService` template/group-buy caching, and sequential notification awaiting in `POST /api/admin/orders/bulk-tracking`. `svelte-check` passed with 0 errors.
  implication: The fix resolves all three contributing causes without regressions.

## Eliminated

## Resolution

root_cause: "1. Fire-and-forget async execution in `src/routes/api/admin/orders/bulk-tracking/+server.ts` (lines 134-149): `notificationService.send()` was invoked without `await` inside the `for (const entry of entries)` loop, and the handler immediately returned the HTTP response at line 159. This caused (a) all notifications in the CSV upload to fire concurrently in an unthrottled burst against Discord's API, and (b) Vercel's serverless runtime (`@sveltejs/adapter-vercel`) to freeze/terminate the function execution context as soon as the HTTP response was returned, killing in-flight notification promises before their 6 Supabase queries + 2 Discord API calls completed (same fire-and-forget pattern also existed in `orders/[id]/+server.ts` line 89 and `orders/[id]/status/+server.ts` line 104); 2. Missing HTTP 429 rate-limit retry/backoff in `src/lib/server/notifications/discord.ts`: `createDMChannel` (lines 30-53, `POST /users/@me/channels` — a single shared route bucket across all recipients) did not handle `429` at all and returned `null` immediately, while `sendMessage` (lines 89-95, `POST /channels/{id}/messages`) detected `429` and read `Retry-After` but immediately returned `{ success: false }` instead of waiting and retrying; 3. Unbatched per-notification DB lookups in `src/lib/server/notifications/service.ts` (6 sequential Supabase queries per order for template, group buy name, user, and preferences) amplified execution time and concurrency contention during bulk sends."
fix: "1. Added `discordFetch` in `src/lib/server/notifications/discord.ts` with automatic HTTP 429 retry/backoff (parsing JSON `retry_after`, `Retry-After`, and `X-RateLimit-Reset-After` headers up to 3 retries), proactive bucket pacing when `X-RateLimit-Remaining === '0'`, and an in-memory `discordUserId -> channelId` cache (`dmChannelCache`); 2. Updated `src/lib/server/notifications/service.ts` to fetch `getUser` and `shouldSendDiscord` concurrently via `Promise.all`, skip redundant `getOrderGroupBuyName` queries when `variables.group_buy_name` is already provided, and cache templates and group buy names on the `NotificationService` instance across batch sends; 3. Updated `src/routes/api/admin/orders/bulk-tracking/+server.ts` (plus `src/routes/api/admin/orders/[id]/+server.ts` and `src/routes/api/admin/orders/[id]/status/+server.ts`) to `await` `notificationService.send()`, pre-fetch `group_buy_config(name)` in the initial bulk orders query, and return `notificationsSent` / `notificationsFailed` counts."
verification: "Verified with unit tests in `src/lib/server/notifications/__tests__/discord-notifications.test.ts` (5/5 passing) and `src/routes/api/admin/orders/__tests__/admin-orders.test.ts` (13/13 passing), plus `npm run check` (`svelte-check` — 0 errors). Guardrail verdict: accepted."
files_changed:
  - src/lib/server/notifications/discord.ts
  - src/lib/server/notifications/service.ts
  - src/routes/api/admin/orders/bulk-tracking/+server.ts
  - src/routes/api/admin/orders/[id]/+server.ts
  - src/routes/api/admin/orders/[id]/status/+server.ts
  - src/lib/server/notifications/__tests__/discord-notifications.test.ts
