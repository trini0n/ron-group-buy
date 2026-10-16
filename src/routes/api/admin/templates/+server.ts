/**
 * Admin API for managing notification templates
 * GET: List all templates
 * PUT: Update a template
 */

import { json, error, type RequestEvent } from '@sveltejs/kit'
import { requireAdminWithClient } from '$lib/server/admin'

export const GET = async ({ locals }: RequestEvent) => {
  const { adminClient } = await requireAdminWithClient(locals)

  const { data: templates, error: fetchError } = await adminClient
    .from('notification_templates')
    .select('*')
    .order('type', { ascending: true })

  if (fetchError) {
    throw error(500, 'Failed to fetch templates')
  }

  return json({ templates })
}
