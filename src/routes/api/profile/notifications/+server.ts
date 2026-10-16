import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { logger } from '$lib/server/logger'
import { z } from 'zod'

const notificationPreferencesSchema = z.object({
  email_order_confirmed: z.boolean().optional(),
  email_invoice_sent: z.boolean().optional(),
  email_payment_received: z.boolean().optional(),
  email_order_shipped: z.boolean().optional(),
  discord_order_shipped: z.boolean().optional(),
  discord_payment_reminder: z.boolean().optional(),
  discord_order_status_change: z.boolean().optional(),
  discord_tracking_added: z.boolean().optional(),
  email_order_status: z.boolean().optional(),
  email_promotions: z.boolean().optional(),
  email_group_buy_updates: z.boolean().optional(),
  discord_order_status: z.boolean().optional(),
  discord_promotions: z.boolean().optional(),
  discord_group_buy_updates: z.boolean().optional()
}).strict()

// Update notification preferences
export const PUT: RequestHandler = async ({ request, locals }) => {
  if (!locals.user) {
    throw error(401, 'Unauthorized')
  }

  let preferences
  try {
    preferences = notificationPreferencesSchema.parse(await request.json())
  } catch {
    throw error(400, 'Invalid notification preferences')
  }

  // Upsert notification preferences
  const { error: upsertError } = await locals.supabase.from('notification_preferences').upsert({
    user_id: locals.user.id,
    ...preferences
  })

  if (upsertError) {
    logger.error({ error: upsertError }, 'Error updating notifications')
    throw error(500, 'Failed to update notification preferences')
  }

  return json({ success: true })
}

