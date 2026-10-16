import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { requireAdminWithClient } from '$lib/server/admin'
import { logger } from '$lib/server/logger'
import { z } from 'zod'

const ResolveSyncAlertSchema = z.object({
  alertId: z.string().min(1),
  notes: z.string().optional()
})

// GET - Fetch sync duplicate alerts
export const GET: RequestHandler = async ({ locals, url }) => {
  const { adminClient } = await requireAdminWithClient(locals)

  const showResolved = url.searchParams.get('resolved') === 'true'

  let query = adminClient.from('sync_duplicate_alerts').select('*').order('sync_timestamp', { ascending: false })

  if (!showResolved) {
    query = query.eq('resolved', false)
  }

  const { data: alerts, error: fetchError } = await query

  if (fetchError) {
    logger.error({ error: fetchError }, 'Error fetching sync alerts')
    throw error(500, 'Failed to fetch sync alerts')
  }

  return json({
    alerts: alerts || [],
    count: alerts?.length || 0
  })
}

// POST - Mark alert as resolved
export const POST: RequestHandler = async ({ locals, request }) => {
  const { user, adminClient } = await requireAdminWithClient(locals)

  const parseResult = ResolveSyncAlertSchema.safeParse(await request.json())
  if (!parseResult.success) {
    return json({ error: 'Invalid request body', issues: parseResult.error.issues }, { status: 400 })
  }
  const { alertId, notes } = parseResult.data

  const { error: updateError } = await adminClient
    .from('sync_duplicate_alerts')
    .update({
      resolved: true,
      resolved_at: new Date().toISOString(),
      resolved_by: user.id,
      notes: notes || null
    })
    .eq('id', alertId)

  if (updateError) {
    logger.error({ error: updateError }, 'Error resolving alert')
    throw error(500, 'Failed to resolve alert')
  }

  return json({ success: true })
}
