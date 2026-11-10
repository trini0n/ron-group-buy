# GSD Debug Knowledge Base

Resolved debug sessions. Used by `gsd-debugger` to surface known-pattern hypotheses at the start of new investigations.

---

## tracking-dm-rate-limit-upload — Intermittent missed Discord tracking DMs during bulk tracking CSV upload
- **Date:** 2026-11-09
- **Error patterns:** Discord DM not received, intermittent misses during bulk tracking upload, 429 rate limited, Failed to create DM channel, fire and forget serverless freeze
- **Root cause(s):** 1. Fire-and-forget `notificationService.send()` in `src/routes/api/admin/orders/bulk-tracking/+server.ts` launched all notification promises concurrently in an unthrottled burst and returned the HTTP response immediately, causing Vercel's serverless runtime (`@sveltejs/adapter-vercel`) to freeze/terminate in-flight promises before their 6 Supabase queries + 2 Discord API calls finished; 2. `src/lib/server/notifications/discord.ts` lacked HTTP 429 retry/backoff handling (`createDMChannel` returned `null` immediately on 429 against the shared `POST /users/@me/channels` bucket, and `sendMessage` returned `{ success: false }` on 429 without waiting for `Retry-After`) and did not cache DM channel IDs; 3. `NotificationService.send()` repeated template and group buy DB queries on every order in a batch.
- **Fix:** Added `discordFetch` with automatic HTTP 429 retry/backoff (`retry_after` / `Retry-After` / `X-RateLimit-Reset-After`), proactive `X-RateLimit-Remaining === '0'` pacing, and `discordUserId -> channelId` caching in `discord.ts`; cached templates and group buy names on `NotificationService` and parallelized user/preference lookups in `service.ts`; awaited `notificationService.send()` sequentially in `bulk-tracking/+server.ts`, `orders/[id]/+server.ts`, and `orders/[id]/status/+server.ts`.
- **Files changed:** src/lib/server/notifications/discord.ts, src/lib/server/notifications/service.ts, src/routes/api/admin/orders/bulk-tracking/+server.ts, src/routes/api/admin/orders/[id]/+server.ts, src/routes/api/admin/orders/[id]/status/+server.ts, src/lib/server/notifications/__tests__/discord-notifications.test.ts
- **Why not caught:** No unit tests existed for `discord.ts`, `NotificationService`, or `bulk-tracking/+server.ts` verifying rate-limit retries or completion of notification promises before handler return.
- **Recurrence guard:** Regression test suite `src/lib/server/notifications/__tests__/discord-notifications.test.ts:Discord DM rate-limit handling & bulk tracking notifications` verifying 429 retry/backoff, DM channel caching, template/group-buy caching, and sequential notification awaiting prior to response return.
---
