import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { checkEmailConflict } from '$lib/auth/conflicts'
import { AUTH_ERROR_CODES, createAuthError, AUTH_ERROR_HTTP_STATUS } from '$lib/auth/errors'
import { logger } from '$lib/server/logger'
import { createRateLimiter, getClientIp } from '$lib/server/rate-limiter'

const checkRateLimit = createRateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 })

// Add password to account
export const POST: RequestHandler = async ({ request, locals }) => {
  const ip = getClientIp(request)
  const { limited } = checkRateLimit(ip)
  if (limited) {
    throw error(429, 'Too many requests')
  }

  if (!locals.user) {
    throw error(401, 'Unauthorized')
  }

  try {
    const { password } = await request.json()

    // Validate password
    if (!password || password.length < 8) {
      throw error(400, 'Password must be at least 8 characters')
    }

    // Check if user already has a password
    const { data: identitiesData } = await locals.supabase.auth.getUserIdentities()
    const hasPassword = identitiesData?.identities?.some((i: any) => i.provider === 'email')

    if (hasPassword) {
      throw error(400, 'Account already has a password. Use PATCH to change it.')
    }

    // Check if email is used by another account
    const userEmail = locals.user.email
    if (userEmail) {
      const conflict = await checkEmailConflict(locals.supabase, locals.user.id, userEmail)
      if (conflict) {
        // Return conflict error with details for UI
        return json(
          createAuthError(AUTH_ERROR_CODES.EMAIL_ALREADY_IN_USE, {
            conflictUserId: conflict.conflictingUserId,
            conflictingEmail: conflict.conflictingUserEmail
          }),
          { status: AUTH_ERROR_HTTP_STATUS[AUTH_ERROR_CODES.EMAIL_ALREADY_IN_USE] }
        )
      }
    }

    // Add password to account
    const { error: updateError } = await locals.supabase.auth.updateUser({
      password
    })

    if (updateError) {
      logger.error({ error: updateError }, 'Error adding password')
      throw error(500, updateError.message || 'Failed to add password')
    }

    return json({ success: true })
  } catch (err: any) {
    logger.error({ error: err }, 'Add password error')
    if (err.status) throw err
    throw error(500, err.message || 'Failed to add password')
  }
}

// Change existing password
export const PATCH: RequestHandler = async ({ request, locals }) => {
  const ip = getClientIp(request)
  const { limited } = checkRateLimit(ip)
  if (limited) {
    throw error(429, 'Too many requests')
  }

  if (!locals.user) {
    throw error(401, 'Unauthorized')
  }

  try {
    const { currentPassword, newPassword } = await request.json()

    // Validate new password
    if (!newPassword || newPassword.length < 8) {
      throw error(400, 'New password must be at least 8 characters')
    }

    // Require current password for verification
    if (!currentPassword) {
      throw error(400, 'Current password is required')
    }

    // Verify current password by attempting to sign in
    const { error: signInError } = await locals.supabase.auth.signInWithPassword({
      email: locals.user.email || '',
      password: currentPassword
    })

    if (signInError) {
      throw error(401, 'Current password is incorrect')
    }

    // Update password
    const { error: updateError } = await locals.supabase.auth.updateUser({
      password: newPassword
    })

    if (updateError) {
      logger.error({ error: updateError }, 'Error changing password')
      throw error(500, updateError.message || 'Failed to change password')
    }

    return json({ success: true })
  } catch (err: any) {
    logger.error({ error: err }, 'Change password error')
    if (err.status) throw err
    throw error(500, err.message || 'Failed to change password')
  }
}
