/**
 * Unit tests for CartService
 * Focuses on batch operations and price cache efficiency.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { CartService } from '../cart-service'
import * as pricingModule from '../pricing'
import { FALLBACK_PRICES } from '../pricing'

// ─── Supabase mock builder ──────────────────────────────────────────────────

function buildSupabaseMock(overrides: Record<string, unknown> = {}) {
  // Default chainable query mock
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    single: vi.fn().mockResolvedValue({ data: null, error: null }),
    insert: vi.fn().mockResolvedValue({ data: [], error: null }),
    upsert: vi.fn().mockResolvedValue({ data: [], error: null }),
    update: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis()
  }

  return {
    from: vi.fn().mockReturnValue(chain),
    _chain: chain,
    ...overrides
  }
}

// ─── Fixtures ───────────────────────────────────────────────────────────────

function makeCard(id: string, type = 'Normal') {
  return {
    id,
    card_name: `Card ${id}`,
    card_type: type,
    is_in_stock: true,
    set_code: 'TST',
    collector_number: '1',
    language: 'en',
    color_identity: null,
    mana_cost: null,
    type_line: null,
    flavor_name: null,
    is_retro: false,
    is_extended: false,
    is_borderless: false,
    is_showcase: false,
    is_new: false,
    serial: id + '-serial',
    scryfall_id: null,
    ron_image_url: null
  }
}

// ─── CartService.addItems — price cache efficiency ───────────────────────────

describe('CartService.addItems — price cache efficiency', () => {
  beforeEach(() => {
    vi.spyOn(pricingModule, 'fetchPrices').mockResolvedValue(FALLBACK_PRICES)
  })

  it('calls fetchPrices exactly once regardless of how many items are in the batch', async () => {
    const cards = [makeCard('a', 'Normal'), makeCard('b', 'Foil'), makeCard('c', 'Raised Foil')]

    // Build a mock that returns all three cards on the .in() query
    const supabase = buildSupabaseMock()
    const chain = supabase._chain

    // Sequence of calls made by addItems:
    // 1. carts.select('version').eq(...).single() → cart exists
    // 2. cards.select('*').in('id', [...]) → card data
    // 3. cart_items.select(...).eq(...) → existing items
    // 4. cart_items.insert(...)

    let callCount = 0
    chain.single.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        // First call: get cart version
        return Promise.resolve({ data: { version: 1 }, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    })

    // .in() returns the card list
    chain.in.mockResolvedValue({ data: cards, error: null })

    // existing cart items – none
    chain.maybeSingle.mockResolvedValue({ data: null, error: null })
    chain.eq.mockReturnThis()

    // For getCartWithItems called at the end
    const finalChain = buildSupabaseMock()
    finalChain._chain.single.mockResolvedValue({
      data: { id: 'cart-1', version: 2 },
      error: null
    })
    finalChain._chain.eq.mockReturnThis()
    finalChain._chain.order.mockResolvedValue({ data: [], error: null })

    // Make each `from()` call return the right thing based on table name
    supabase.from.mockImplementation((table: string) => {
      if (table === 'carts') return finalChain._chain
      return chain
    })

    const service = new CartService(supabase as any)
    await service.addItems('cart-1', [
      { card_id: 'a', quantity: 1 },
      { card_id: 'b', quantity: 2 },
      { card_id: 'c', quantity: 1 }
    ])

    // fetchPrices should be called ONCE to warm the cache, then NOT again per-card
    expect(vi.mocked(pricingModule.fetchPrices)).toHaveBeenCalledTimes(1)
  })
})

// ─── CartService.addItems — batch insert vs individual ──────────────────────

describe('CartService.addItems — batch inserts', () => {
  it('inserts all new items in a single DB call, not N separate calls', async () => {
    vi.spyOn(pricingModule, 'fetchPrices').mockResolvedValue(FALLBACK_PRICES)

    const cards = [makeCard('x', 'Normal'), makeCard('y', 'Foil')]

    const supabase = buildSupabaseMock()
    const chain = supabase._chain

    let cartSingleCalled = false
    chain.single.mockImplementation(() => {
      if (!cartSingleCalled) {
        cartSingleCalled = true
        return Promise.resolve({ data: { version: 0 }, error: null })
      }
      // getCartWithItems final fetch
      return Promise.resolve({ data: { id: 'cart-1', version: 1 }, error: null })
    })

    chain.in.mockResolvedValue({ data: cards, error: null })
    chain.eq.mockReturnThis()
    chain.order.mockResolvedValue({ data: [], error: null })

    // No existing items
    chain.maybeSingle.mockResolvedValue({ data: null, error: null })

    supabase.from.mockReturnValue(chain)

    const service = new CartService(supabase as any)
    await service.addItems('cart-1', [
      { card_id: 'x', quantity: 1 },
      { card_id: 'y', quantity: 1 }
    ])

    // insert should be called once with both items, not twice
    const insertCalls = chain.insert.mock.calls
    const cartItemInserts = insertCalls.filter(
      (call: unknown[]) => Array.isArray(call[0]) && (call[0] as unknown[]).length > 0
    )
    expect(cartItemInserts.length).toBe(1)
    expect((cartItemInserts[0] as unknown[][])[0]).toHaveLength(2)
  })
})

// ─── Guest Cart Safety Boundary ─────────────────────────────────────────────

describe('CartService — Guest Cart Safety Boundary', () => {
  it('throws when guestId is empty or whitespace in getGuestCart', async () => {
    const supabase = buildSupabaseMock()
    const service = new CartService(supabase as any)

    await expect(service.getGuestCart('')).rejects.toThrow('Invalid guest token')
    await expect(service.getGuestCart('   ')).rejects.toThrow('Invalid guest token')
    await expect(service.getGuestCart(null as any)).rejects.toThrow('Invalid guest token')
    await expect(service.getGuestCart(undefined as any)).rejects.toThrow('Invalid guest token')
  })

  it('scopes getGuestCart by guest_id and excludes merged carts', async () => {
    const supabase = buildSupabaseMock()
    const chain = supabase._chain

    chain.maybeSingle.mockResolvedValue({ data: { id: 'cart-123' }, error: null })
    chain.single.mockResolvedValue({
      data: { id: 'cart-123', user_id: null, guest_id: 'guest-abc' },
      error: null
    })
    chain.order.mockResolvedValue({ data: [], error: null })

    const service = new CartService(supabase as any)
    const cart = await service.getGuestCart('guest-abc')

    expect(supabase.from).toHaveBeenCalledWith('carts')
    expect(chain.eq).toHaveBeenCalledWith('guest_id', 'guest-abc')
    expect(chain.is).toHaveBeenCalledWith('merged_into_cart_id', null)
    expect(cart?.id).toBe('cart-123')
  })

  it('validates guestId and userId in getOrCreateCart', async () => {
    const supabase = buildSupabaseMock()
    const service = new CartService(supabase as any)

    await expect(service.getOrCreateCart(undefined, '')).rejects.toThrow('Invalid guest token')
    await expect(service.getOrCreateCart(undefined, '   ')).rejects.toThrow('Invalid guest token')
    await expect(service.getOrCreateCart('', undefined)).rejects.toThrow('Invalid user ID')
    await expect(service.getOrCreateCart('   ', undefined)).rejects.toThrow('Invalid user ID')
    await expect(service.getOrCreateCart(undefined, undefined)).rejects.toThrow(
      'Either userId or guestId must be provided'
    )
  })

  it('scopes getOrCreateCart query to guest_id for guest users', async () => {
    const supabase = buildSupabaseMock()
    const chain = supabase._chain

    chain.maybeSingle.mockResolvedValue({
      data: { id: 'guest-cart-1', guest_id: 'token-xyz' },
      error: null
    })

    const service = new CartService(supabase as any)
    const cart = await service.getOrCreateCart(undefined, 'token-xyz')

    expect(supabase.from).toHaveBeenCalledWith('carts')
    expect(chain.eq).toHaveBeenCalledWith('guest_id', 'token-xyz')
    expect(cart.id).toBe('guest-cart-1')
  })

  it('scopes addItem updates by both item id and cart_id', async () => {
    vi.spyOn(pricingModule, 'fetchPrices').mockResolvedValue(FALLBACK_PRICES)

    const supabase = buildSupabaseMock()
    const chain = supabase._chain

    // Cart version fetch
    chain.single.mockImplementation(() =>
      Promise.resolve({
        data: { id: 'cart-99', version: 1, card_name: 'Card A', card_type: 'Normal', is_in_stock: true },
        error: null
      })
    )

    // Existing item found in cart
    chain.maybeSingle.mockResolvedValue({
      data: { id: 'item-1', quantity: 2 },
      error: null
    })

    chain.order.mockResolvedValue({ data: [], error: null })

    const service = new CartService(supabase as any)
    await service.addItem('cart-99', 'card-1', 1)

    // Verify update was scoped to BOTH id and cart_id
    expect(chain.update).toHaveBeenCalledWith({ quantity: 3 })
    expect(chain.eq).toHaveBeenCalledWith('id', 'item-1')
    expect(chain.eq).toHaveBeenCalledWith('cart_id', 'cart-99')
  })
})

