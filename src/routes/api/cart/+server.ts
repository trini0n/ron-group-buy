// Cart API - GET, POST operations
import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import { CartService } from '$lib/server/cart-service'
import { createAdminClient } from '$lib/server/admin'
import { logger } from '$lib/server/logger'
import { z } from 'zod'

const AddToCartSchema = z.object({
  card_id: z.string().min(1),
  quantity: z.number().int().min(1).max(99).default(1),
  expected_version: z.number().int().optional()
})

// GET /api/cart - Get current cart with validation
export const GET: RequestHandler = async ({ locals, cookies, setHeaders }) => {
  // Cart data is user-specific and mutates frequently (add/remove/merge).
  // no-store prevents stale browser-cached responses from clearing the cart
  // when syncFromServer() is called shortly after a mutation.
  setHeaders({
    'Cache-Control': 'no-store'
  })

  const guestId = cookies.get('guest_cart_id')

  // Unauthenticated visitors with no guest cookie have an empty cart; avoid creating admin client
  if (!locals.user && guestId === undefined) {
    return json({
      cart: null,
      items: [],
      bundles: [],
      version: 0,
      validation: null
    })
  }

  // Guard: validate guest token if unauthenticated
  if (!locals.user) {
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
      cart = await cartService.getUserCart(locals.user.id)
    } else if (guestId) {
      // Guest with existing cart
      cart = await cartService.getGuestCart(guestId)
    }

    if (!cart) {
      return json({
        cart: null,
        items: [],
        version: 0,
        validation: null
      })
    }

    // Validate cart and return any issues
    const validation = await cartService.validateCart(cart.id)

    return json({
      cart: {
        id: cart.id,
        version: cart.version,
        user_id: cart.user_id,
        guest_id: cart.guest_id
      },
      items: cart.items.map((item) => ({
        id: item.id,
        card: item.card,
        quantity: item.quantity,
        price_at_add: item.price_at_add,
        added_at: item.added_at
      })),
      bundles: cart.bundles,
      version: cart.version,
      validation
    })
  } catch (err) {
    logger.error({ error: err }, 'Error fetching cart')
    throw error(500, 'Failed to fetch cart')
  }
}

// POST /api/cart - Add item to cart
export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const parseResult = AddToCartSchema.safeParse(await request.json())
  if (!parseResult.success) {
    return json({ error: 'Invalid request body', issues: parseResult.error.issues }, { status: 400 })
  }
  const { card_id, quantity, expected_version } = parseResult.data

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

    const result = await cartService.addItem(cart.id, card_id, quantity, expected_version)

    if (!result.success) {
      if (result.error?.includes('Version mismatch')) {
        throw error(409, result.error)
      }
      throw error(400, result.error || 'Failed to add item')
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
        })) || []
    })
  } catch (err: any) {
    if (err.status) throw err
    logger.error({ error: err }, 'Error adding to cart')
    throw error(500, 'Failed to add item to cart')
  }
}

// DELETE /api/cart - Clear entire cart
export const DELETE: RequestHandler = async ({ locals, cookies }) => {
  const guestId = cookies.get('guest_cart_id')

  if (!locals.user) {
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
      cart = await cartService.getUserCart(locals.user.id)
    } else if (guestId) {
      cart = await cartService.getGuestCart(guestId)
    }

    if (!cart) {
      return json({ success: true })
    }

    await cartService.clearCart(cart.id)

    return json({ success: true })
  } catch (err) {
    logger.error({ error: err }, 'Error clearing cart')
    throw error(500, 'Failed to clear cart')
  }
}
