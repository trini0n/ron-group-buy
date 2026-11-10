/**
 * Discord DM channel implementation
 * Sends direct messages to users via Discord bot
 */

import { DISCORD_BOT_TOKEN } from '$env/static/private';
import type { SendResult } from './types';
import { logger } from '$lib/server/logger';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 15_000;
const SAFETY_BUFFER_MS = 50;

/**
 * In-memory cache of Discord user ID -> DM channel ID.
 * Avoids hitting the shared POST /users/@me/channels rate-limit bucket
 * repeatedly for the same recipient.
 */
const dmChannelCache = new Map<string, string>();

/**
 * Tracks when each Discord route bucket resets when X-RateLimit-Remaining hits 0.
 */
const bucketResetAt: Record<'dm_channel' | 'send_message', number> = {
  dm_channel: 0,
  send_message: 0
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Clears in-memory DM channel and rate-limit state (used in tests).
 */
export function resetDiscordRateLimitState(): void {
  dmChannelCache.clear();
  bucketResetAt.dm_channel = 0;
  bucketResetAt.send_message = 0;
}

/**
 * Parses retry delay in milliseconds from a Discord 429 response body and headers.
 */
function parseRetryAfterMs(
  headerRetryAfter: string | null,
  headerResetAfter: string | null,
  bodyText: string,
  attempt: number
): number {
  let retrySeconds: number | null = null;

  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText) as { retry_after?: number };
      if (typeof parsed.retry_after === 'number' && Number.isFinite(parsed.retry_after) && parsed.retry_after > 0) {
        retrySeconds = parsed.retry_after;
      }
    } catch {
      // Ignore non-JSON error bodies
    }
  }

  if (retrySeconds === null && headerRetryAfter) {
    const val = Number.parseFloat(headerRetryAfter);
    if (Number.isFinite(val) && val > 0) {
      retrySeconds = val;
    }
  }

  if (retrySeconds === null && headerResetAfter) {
    const val = Number.parseFloat(headerResetAfter);
    if (Number.isFinite(val) && val > 0) {
      retrySeconds = val;
    }
  }

  if (retrySeconds === null) {
    retrySeconds = Math.pow(2, attempt);
  }

  return Math.min(Math.ceil(retrySeconds * 1000) + SAFETY_BUFFER_MS, MAX_RETRY_WAIT_MS);
}

/**
 * Executes a Discord API request with proactive bucket pacing and automatic 429 retry/backoff.
 */
async function discordFetch(
  url: string,
  init: RequestInit,
  bucket: 'dm_channel' | 'send_message'
): Promise<Response> {
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
    const now = Date.now();
    if (bucketResetAt[bucket] > now) {
      await sleep(bucketResetAt[bucket] - now);
    }

    const response = await fetch(url, init);

    // Proactively pace subsequent requests if the current bucket is exhausted
    const remaining = response.headers?.get?.('X-RateLimit-Remaining');
    const resetAfter = response.headers?.get?.('X-RateLimit-Reset-After');
    if (remaining === '0' && resetAfter) {
      const resetSec = Number.parseFloat(resetAfter);
      if (Number.isFinite(resetSec) && resetSec > 0) {
        const waitMs = Math.min(Math.ceil(resetSec * 1000) + SAFETY_BUFFER_MS, MAX_RETRY_WAIT_MS);
        bucketResetAt[bucket] = Math.max(bucketResetAt[bucket], Date.now() + waitMs);
      }
    }

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryHeader = response.headers?.get?.('Retry-After') ?? null;
      const resetHeader = response.headers?.get?.('X-RateLimit-Reset-After') ?? null;
      const bodyText = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      const waitMs = parseRetryAfterMs(retryHeader, resetHeader, bodyText, attempt);

      bucketResetAt[bucket] = Math.max(bucketResetAt[bucket], Date.now() + waitMs);
      logger.warn(
        { bucket, attempt: attempt + 1, maxRetries: MAX_RATE_LIMIT_RETRIES, waitMs },
        'Discord API rate limited (429), waiting before retry'
      );
      await sleep(waitMs);
      continue;
    }

    return response;
  }

  throw new Error('Exhausted Discord API retries');
}

interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

interface DiscordChannel {
  id: string;
  type: number;
}

/**
 * Creates a DM channel with a user (or returns cached channel ID)
 * Required before sending DMs to a user for the first time
 */
async function createDMChannel(discordUserId: string): Promise<string | null> {
  const cached = dmChannelCache.get(discordUserId);
  if (cached) {
    return cached;
  }

  try {
    const response = await discordFetch(
      `${DISCORD_API_BASE}/users/@me/channels`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bot ${DISCORD_BOT_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ recipient_id: discordUserId })
      },
      'dm_channel'
    );

    if (!response.ok) {
      const error = await response.text();
      logger.error({ discordUserId, status: response.status, error }, 'Failed to create DM channel');
      return null;
    }

    const channel: DiscordChannel = await response.json();
    if (channel?.id) {
      dmChannelCache.set(discordUserId, channel.id);
    }
    return channel.id;
  } catch (err) {
    logger.error({ discordUserId, error: err }, 'Exception creating DM channel');
    return null;
  }
}

/**
 * Sends a message to a Discord channel
 */
async function sendMessage(
  channelId: string,
  content: string,
  embed?: DiscordEmbed
): Promise<SendResult> {
  try {
    const body: Record<string, unknown> = { content };
    if (embed) {
      body.embeds = [embed];
    }

    const response = await discordFetch(
      `${DISCORD_API_BASE}/channels/${channelId}/messages`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bot ${DISCORD_BOT_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      },
      'send_message'
    );

    if (!response.ok) {
      const errorText = await response.text();

      // Check for specific error codes
      if (response.status === 403) {
        return {
          success: false,
          error: 'User has DMs disabled or has blocked the bot'
        };
      }

      if (response.status === 429) {
        const retryAfter = response.headers?.get?.('Retry-After');
        return {
          success: false,
          error: `Rate limited. Retry after ${retryAfter}s`
        };
      }

      return { success: false, error: `Discord API error: ${response.status} - ${errorText}` };
    }

    const message = await response.json();
    return { success: true, messageId: message.id };
  } catch (err) {
    logger.error({ channelId, error: err }, 'Exception sending Discord message');
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}

/**
 * Sends a Discord DM to a user
 *
 * @param discordUserId - The user's Discord ID (snowflake)
 * @param message - The message content to send
 * @param embed - Optional rich embed
 * @returns SendResult indicating success/failure
 */
export async function sendDiscordDM(
  discordUserId: string,
  message: string,
  embed?: DiscordEmbed
): Promise<SendResult> {
  if (!DISCORD_BOT_TOKEN) {
    logger.warn({}, 'DISCORD_BOT_TOKEN not configured, skipping DM');
    return { success: false, error: 'Discord bot not configured' };
  }

  if (!discordUserId) {
    return { success: false, error: 'No Discord user ID provided' };
  }

  // Create DM channel
  const channelId = await createDMChannel(discordUserId);
  if (!channelId) {
    return { success: false, error: 'Failed to create DM channel' };
  }

  // Send message
  return await sendMessage(channelId, message, embed);
}

/**
 * Check if Discord bot is configured
 */
export function isDiscordConfigured(): boolean {
  return !!DISCORD_BOT_TOKEN;
}
