import type { RequestHandler } from './$types'
import { json, error } from '@sveltejs/kit'
import { requireAdminWithClient } from '$lib/server/admin'
import { logger } from '$lib/server/logger'

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
  const { adminClient } = await requireAdminWithClient(locals)

  const body = await request.json()
  const { admin_notes, is_blocked, blocked_reason } = body

  // Build update object
  const updateData: Record<string, unknown> = {}

  if (admin_notes !== undefined) updateData.admin_notes = admin_notes
  if (is_blocked !== undefined) updateData.is_blocked = is_blocked
  if (blocked_reason !== undefined) updateData.blocked_reason = blocked_reason

  // Update user
  const { error: updateError } = await adminClient.from('users').update(updateData).eq('id', params.id)

  if (updateError) {
    logger.error({ error: updateError, userId: params.id }, 'Error updating user')
    throw error(500, 'Failed to update user')
  }

  return json({ success: true })
}
