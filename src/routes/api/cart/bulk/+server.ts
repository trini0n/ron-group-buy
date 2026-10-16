// Bulk Cart API - POST multiple items at once
import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from '@sveltejs/kit'
import { CartService } from '$lib/server/cart-service'
import { createAdminClient } from '$lib/server/admin'
import { logger } from '$lib/server/logger'
import { z } from 'zod'

const BulkCartSchema = z.object({
  items: z
    .array(
      z.object({
        card_id: z.string().min(1),
        quantity: z.number().int().min(1).max(99)
      })
    )
    .min(1),
  expected_version: z.number().int().optional()
})

// POST /api/cart/bulk - Add multiple items to cart at once
export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const parseResult = BulkCartSchema.safeParse(await request.json())
  if (!parseResult.success) {
    return json({ error: 'Invalid request body', issues: parseResult.error.issues }, { status: 400 })
  }
  const { items, expected_version } = parseResult.data

  let guestId: string | undefined
  if (!locals.user) {
    guestId = cookies.get('guest_cart_id')

    if (guestId !== undefined && (typeof guestId !== 'string' || guestId.trim() === '')) {
      throw error(400, 'Invalid guest token')
    }

    if (!guestId) {
      guestId = crypto.randomUUID()
      cookies.set('guest_cart_id', guestId, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 60 * 60 * 24 * 90 // 90 days
      })
    }

    if (!guestId || typeof guestId !== 'string' || guestId.trim() === '') {
      throw error(400, 'Invalid guest token')
    }
  }

  // Use admin client for guests to bypass RLS (guest carts don't have user_id)
  const supabase = locals.user ? locals.supabase : createAdminClient()
  const cartService = new CartService(supabase)

  try {
    let cart

    if (locals.user) {
      // Authenticated user
      cart = await cartService.getOrCreateCart(locals.user.id)
    } else {
      cart = await cartService.getOrCreateCart(undefined, guestId)
    }

    const result = await cartService.addItems(cart.id, items, expected_version)

    if (!result.success) {
      if (result.error?.includes('Version mismatch')) {
        throw error(409, result.error)
      }
      throw error(400, result.error || 'Failed to add items')
    }

    if (!result.cart) {
      throw error(500, 'Cart unavailable')
    }

    return json({
      success: true,
      cart: {
        id: result.cart.id,
        version: result.cart.version
      },
      items:
        result.cart.items?.map((item) => ({
          id: item.id,
          card: item.card,
          quantity: item.quantity
        })) || [],
      added: items.length
    })
  } catch (err: any) {
    if (err.status) throw err
    logger.error({ error: err }, 'Error adding bulk items to cart')
    throw error(500, 'Failed to add items to cart')
  }
}
