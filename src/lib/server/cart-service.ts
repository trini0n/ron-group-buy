// Server-side Cart Service
// Handles all cart operations with proper validation and merge logic

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Card } from './types'
import { logger } from './logger'
import {
  type Cart,
  type CartItem,
  type CartValidationResult,
  type ValidatedCartItem,
  type InvalidCartItem,
  type PriceChange,
  type QuantityAdjustment,
  type MergeReport,
  type MergeAddedItem,
  type MergeCombinedItem,
  type MergeRemovedItem,
  type MergeQtyAdjusted,
  type CartMergeOptions,
  getCardPrice,
  generateCartHash,
  isCartFresh
} from './cart-types'
import { extractCardIdentity, findCardsByIdentity, type CardIdentity, type CardWithIdentity } from './card-identity'
import { fetchPrices, type CardPrices } from './pricing'

export interface CartBundle {
  id: string
  cart_id: string
  set_code: string
  quantity: number
  added_at: string
  updated_at: string
  set: { set_code: string; set_name: string; price: number | null }
}

/**
 * SECURITY: Guest operations use the admin (service-role) client to bypass RLS.
 * All guest queries MUST be scoped by guest_token. Never omit this filter.
 */
export class CartService {
  private _prices: CardPrices | null = null

  /**
   * SECURITY: Guest operations use the admin (service-role) client to bypass RLS.
   * All guest queries MUST be scoped by guest_token. Never omit this filter.
   */
  constructor(private supabase: SupabaseClient) {}

  /** Lazily fetches card type prices (cached per service instance) */
  private async getPrice(effectiveFinish: string): Promise<number> {
    if (!this._prices) {
      this._prices = await fetchPrices(this.supabase)
    }
    return getCardPrice(effectiveFinish, this._prices)
  }

  /**
   * Resolve the effective finish label for a card fetched from the DB.
   * Mirrors getFinishLabel() from $lib/utils but works on plain objects
   * without importing the client-side util into server code.
   * foil_type takes priority over card_type (e.g. 'Raised Foil' > 'Foil').
   * Misprint cards get a separate price key (e.g. 'Normal Misprint').
   */
  private effectiveFinish(card: {
    card_type: string
    foil_type?: string | null
    is_misprint?: boolean | null
  }): string {
    const finish = card.foil_type ?? card.card_type
    if (card.is_misprint) {
      const isAnyFoil = (['Foil', 'Galaxy Foil', 'Raised Foil', 'Surge Foil'] as const).includes(finish as any)
      return isAnyFoil ? 'Foil Misprint' : `${finish} Misprint`
    }
    return finish
  }

  /**
   * Get or create a cart for a user or guest.
   * SECURITY: Guest operations MUST be scoped by guest_token (guest_id).
   */
  async getOrCreateCart(userId?: string, guestId?: string): Promise<Cart> {
    if (guestId !== undefined && (typeof guestId !== 'string' || guestId.trim() === '')) {
      throw new Error('Invalid guest token')
    }
    if (userId !== undefined && (typeof userId !== 'string' || userId.trim() === '')) {
      throw new Error('Invalid user ID')
    }
    if (!userId && !guestId) {
      throw new Error('Either userId or guestId must be provided')
    }

    // Try to find existing cart
    let query = this.supabase
      .from('carts')
      .select(
        'id, user_id, guest_id, version, last_activity_at, expires_at, merged_into_cart_id, previous_user_id, created_at, updated_at'
      )

    if (userId) {
      query = query.eq('user_id', userId)
    } else {
      query = query.eq('guest_id', guestId)
    }

    const { data: existingCart } = await query.maybeSingle()

    if (existingCart) {
      return existingCart as Cart
    }

    // Create new cart
    const { data: newCart, error } = await this.supabase
      .from('carts')
      .insert({
        user_id: userId || null,
        guest_id: guestId || null
      })
      .select()
      .single()

    if (error) throw error
    return newCart as Cart
  }

  /**
   * Get cart with items and full card data
   */
  async getCartWithItems(cartId: string): Promise<Cart & { items: (CartItem & { card: Card })[]; bundles: CartBundle[] }> {
    if (!cartId || typeof cartId !== 'string' || cartId.trim() === '') {
      throw new Error('Invalid cart ID')
    }

    const { data: cart, error: cartError } = await this.supabase
      .from('carts')
      .select(
        'id, user_id, guest_id, version, last_activity_at, expires_at, merged_into_cart_id, previous_user_id, created_at, updated_at'
      )
      .eq('id', cartId)
      .single()

    if (cartError) throw cartError

    const { data: items, error: itemsError } = await this.supabase
      .from('cart_items')
      .select(
        'id, cart_id, card_id, quantity, price_at_add, card_name_snapshot, card_type_snapshot, is_in_stock_snapshot, added_at, card:cards(id, serial, card_name, flavor_name, set_code, set_name, collector_number, language, color_identity, card_type, foil_type, type_line, mana_cost, is_retro, is_extended, is_borderless, is_showcase, is_in_stock, is_new, ron_image_url, scryfall_id, is_misprint)'
      )
      .eq('cart_id', cartId)
      .order('added_at', { ascending: true })

    if (itemsError) throw itemsError

    const bundles = await this.getCartBundles(cartId)

    return {
      ...cart,
      items: items || [],
      bundles
    } as unknown as Cart & { items: (CartItem & { card: Card })[]; bundles: CartBundle[] }
  }

  /**
   * Get cart by user ID with items
   */
  async getUserCart(userId: string): Promise<(Cart & { items: (CartItem & { card: Card })[]; bundles: CartBundle[] }) | null> {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Invalid user ID')
    }

    const { data: cart } = await this.supabase.from('carts').select('id').eq('user_id', userId).maybeSingle()

    if (!cart) return null

    return this.getCartWithItems(cart.id)
  }

  /**
   * Get cart by guest ID with items.
   * SECURITY: Scoped by guest_token (guest_id). Never omit this filter.
   */
  async getGuestCart(guestId: string): Promise<(Cart & { items: (CartItem & { card: Card })[]; bundles: CartBundle[] }) | null> {
    if (!guestId || typeof guestId !== 'string' || guestId.trim() === '') {
      throw new Error('Invalid guest token')
    }

    const { data: cart } = await this.supabase
      .from('carts')
      .select('id')
      .eq('guest_id', guestId)
      .is('merged_into_cart_id', null) // Don't return merged carts
      .maybeSingle()

    if (!cart) return null

    return this.getCartWithItems(cart.id)
  }

  /**
   * Add item to cart with price snapshot
   */
  async addItem(
    cartId: string,
    cardId: string,
    quantity: number,
    expectedVersion?: number
  ): Promise<{ success: boolean; cart: Cart | null; error?: string }> {
    // Get current cart version
    const { data: cart, error: cartError } = await this.supabase
      .from('carts')
      .select('version')
      .eq('id', cartId)
      .single()

    if (cartError) {
      return { success: false, cart: null, error: 'Cart not found' }
    }

    // Optimistic concurrency check
    if (expectedVersion !== undefined && cart.version !== expectedVersion) {
      return {
        success: false,
        cart: null,
        error: `Version mismatch: expected ${expectedVersion}, got ${cart.version}`
      }
    }

    // Get card data for snapshot — include foil_type so pricing uses effective finish
    const { data: card, error: cardError } = await this.supabase
      .from('cards')
      .select('id, card_name, card_type, foil_type, is_in_stock, is_misprint')
      .eq('id', cardId)
      .single()

    if (cardError || !card) {
      return { success: false, cart: null, error: 'Card not found' }
    }

    if (!card.is_in_stock) {
      return { success: false, cart: null, error: 'Card is out of stock' }
    }

    const price = await this.getPrice(this.effectiveFinish(card))

    // Check if item already exists
    const { data: existingItem } = await this.supabase
      .from('cart_items')
      .select('id, quantity')
      .eq('cart_id', cartId)
      .eq('card_id', cardId)
      .maybeSingle()

    if (existingItem) {
      // Update quantity
      const { error: updateError } = await this.supabase
        .from('cart_items')
        .update({ quantity: existingItem.quantity + quantity })
        .eq('id', existingItem.id)
        .eq('cart_id', cartId)

      if (updateError) {
        return { success: false, cart: null, error: updateError.message }
      }
    } else {
      // Insert new item with snapshot
      const { error: insertError } = await this.supabase.from('cart_items').insert({
        cart_id: cartId,
        card_id: cardId,
        quantity,
        price_at_add: price,
        card_name_snapshot: card.card_name,
        card_type_snapshot: card.card_type,
        is_in_stock_snapshot: card.is_in_stock
      })

      if (insertError) {
        return { success: false, cart: null, error: insertError.message }
      }
    }

    // Return updated cart
    const updatedCart = await this.getCartWithItems(cartId)
    return { success: true, cart: updatedCart }
  }

  /**
   * Add multiple items to cart in a single transaction
   */
  async addItems(
    cartId: string,
    items: Array<{ card_id: string; quantity: number }>,
    expectedVersion?: number
  ): Promise<{ success: boolean; cart: Cart | null; error?: string }> {
    // Get current cart version
    const { data: cart, error: cartError } = await this.supabase
      .from('carts')
      .select('version')
      .eq('id', cartId)
      .single()

    if (cartError) {
      return { success: false, cart: null, error: 'Cart not found' }
    }

    // Optimistic concurrency check
    if (expectedVersion !== undefined && cart.version !== expectedVersion) {
      return {
        success: false,
        cart: null,
        error: `Version mismatch: expected ${expectedVersion}, got ${cart.version}`
      }
    }

    // Deduplicate incoming items by card_id, summing quantities.
    // A deck import can list the same card across multiple board types (e.g.
    // mainboard + sideboard) which all resolve to the same card_id. Without
    // dedup, the batch insert hits the UNIQUE(cart_id, card_id) constraint.
    const deduped = new Map<string, { card_id: string; quantity: number }>()
    for (const item of items) {
      const existing = deduped.get(item.card_id)
      if (existing) {
        existing.quantity += item.quantity
      } else {
        deduped.set(item.card_id, { card_id: item.card_id, quantity: item.quantity })
      }
    }
    const dedupedItems = Array.from(deduped.values())

    // Fetch all card data and validate — include foil_type for correct pricing
    const cardIds = dedupedItems.map((item) => item.card_id)
    const { data: cards, error: cardsError } = await this.supabase
      .from('cards')
      .select('id, card_name, card_type, foil_type, is_in_stock, is_misprint')
      .in('id', cardIds)

    if (cardsError) {
      return { success: false, cart: null, error: 'Failed to fetch card data' }
    }

    // Create a map for quick lookup
    const cardMap = new Map(cards?.map((card) => [card.id, card]) || [])

    // Validate all cards exist and are in stock
    const invalidCards: string[] = []
    const outOfStockCards: string[] = []

    for (const item of dedupedItems) {
      const card = cardMap.get(item.card_id)
      if (!card) {
        invalidCards.push(item.card_id)
      } else if (!card.is_in_stock) {
        outOfStockCards.push(card.card_name)
      }
    }

    if (invalidCards.length > 0) {
      return { success: false, cart: null, error: `${invalidCards.length} card(s) not found` }
    }

    if (outOfStockCards.length > 0) {
      return {
        success: false,
        cart: null,
        error: `${outOfStockCards.length} card(s) out of stock: ${outOfStockCards.slice(0, 3).join(', ')}${outOfStockCards.length > 3 ? '...' : ''}`
      }
    }

    // Get existing cart items to check for duplicates
    const { data: existingItems } = await this.supabase
      .from('cart_items')
      .select('id, card_id, quantity')
      .eq('cart_id', cartId)

    const existingMap = new Map(existingItems?.map((item) => [item.card_id, item]) || [])

    // Warm the price cache once before the loop so getCardPrice is synchronous
    if (!this._prices) {
      this._prices = await fetchPrices(this.supabase)
    }

    // Prepare items to insert or update
    const itemsToInsert: Array<{
      cart_id: string
      card_id: string
      quantity: number
      price_at_add: number
      card_name_snapshot: string
      card_type_snapshot: string
      is_in_stock_snapshot: boolean
    }> = []

    const itemsToUpdate: Array<{ id: string; quantity: number }> = []

    for (const item of dedupedItems) {
      const card = cardMap.get(item.card_id)!
      const price = getCardPrice(this.effectiveFinish(card), this._prices)
      const existing = existingMap.get(item.card_id)

      if (existing) {
        // Update quantity
        itemsToUpdate.push({
          id: existing.id,
          quantity: existing.quantity + item.quantity
        })
      } else {
        // Insert new item
        itemsToInsert.push({
          cart_id: cartId,
          card_id: item.card_id,
          quantity: item.quantity,
          price_at_add: price,
          card_name_snapshot: card.card_name,
          card_type_snapshot: card.card_type,
          is_in_stock_snapshot: card.is_in_stock
        })
      }
    }

    // Execute inserts
    if (itemsToInsert.length > 0) {
      const { error: insertError } = await this.supabase.from('cart_items').insert(itemsToInsert)

      if (insertError) {
        return { success: false, cart: null, error: insertError.message }
      }
    }

    // Execute updates for existing items (use .update(), not .upsert(), because
    // upsert checks NOT NULL constraints on cart_id/card_id before conflict resolution)
    if (itemsToUpdate.length > 0) {
      const updatePromises = itemsToUpdate.map((update) =>
        this.supabase
          .from('cart_items')
          .update({ quantity: update.quantity })
          .eq('id', update.id)
          .eq('cart_id', cartId)
      )

      const results = await Promise.all(updatePromises)
      const updateError = results.find((r) => r.error)?.error
      if (updateError) {
        return { success: false, cart: null, error: updateError.message }
      }
    }

    // Return updated cart
    const updatedCart = await this.getCartWithItems(cartId)
    return { success: true, cart: updatedCart }
  }

  /**
   * Update item quantity
   */
  async updateItemQuantity(
    cartId: string,
    itemId: string,
    quantity: number,
    expectedVersion?: number
  ): Promise<{ success: boolean; cart: Cart | null; error?: string }> {
    // Get current cart version
    const { data: cart, error: cartError } = await this.supabase
      .from('carts')
      .select('version')
      .eq('id', cartId)
      .single()

    if (cartError) {
      return { success: false, cart: null, error: 'Cart not found' }
    }

    // Optimistic concurrency check
    if (expectedVersion !== undefined && cart.version !== expectedVersion) {
      return {
        success: false,
        cart: null,
        error: `Version mismatch: expected ${expectedVersion}, got ${cart.version}`
      }
    }

    if (quantity <= 0) {
      // Remove item
      const { error } = await this.supabase.from('cart_items').delete().eq('id', itemId).eq('cart_id', cartId)

      if (error) {
        return { success: false, cart: null, error: error.message }
      }
    } else {
      // Update quantity
      const { error } = await this.supabase
        .from('cart_items')
        .update({ quantity })
        .eq('id', itemId)
        .eq('cart_id', cartId)

      if (error) {
        return { success: false, cart: null, error: error.message }
      }
    }

    const updatedCart = await this.getCartWithItems(cartId)
    return { success: true, cart: updatedCart }
  }

  /**
   * Remove item from cart
   */
  async removeItem(
    cartId: string,
    itemId: string,
    expectedVersion?: number
  ): Promise<{ success: boolean; cart: Cart | null; error?: string }> {
    return this.updateItemQuantity(cartId, itemId, 0, expectedVersion)
  }

  /**
   * Clear all items and bundles from cart
   */
  async clearCart(cartId: string): Promise<{ success: boolean; error?: string }> {
    const { error } = await this.supabase.from('cart_items').delete().eq('cart_id', cartId)
    if (error) return { success: false, error: error.message }

    const { error: bundleError } = await this.supabase.from('cart_bundles').delete().eq('cart_id', cartId)
    if (bundleError) return { success: false, error: bundleError.message }

    return { success: true }
  }

  /**
   * Validate cart items against current inventory and prices
   */
  async validateCart(cartId: string): Promise<CartValidationResult> {
    const cart = await this.getCartWithItems(cartId)

    const valid_items: ValidatedCartItem[] = []
    const invalid_items: InvalidCartItem[] = []
    const price_changes: PriceChange[] = []
    const quantity_adjustments: QuantityAdjustment[] = []

    for (const item of cart.items) {
      const card = item.card

      if (!card) {
        // Card was deleted
        invalid_items.push({
          cart_item_id: item.id,
          card_id: item.card_id,
          card_name: item.card_name_snapshot || 'Unknown Card',
          reason: 'listing_removed',
          requested_quantity: item.quantity
        })
        continue
      }

      if (!card.is_in_stock) {
        // Card is now out of stock
        invalid_items.push({
          cart_item_id: item.id,
          card_id: item.card_id,
          card_name: card.card_name,
          reason: 'sold_out',
          requested_quantity: item.quantity
        })
        continue
      }

      const currentPrice = await this.getPrice(this.effectiveFinish(card))

      // Check for price changes
      if (item.price_at_add && item.price_at_add !== currentPrice) {
        price_changes.push({
          cart_item_id: item.id,
          card_name: card.card_name,
          old_price: item.price_at_add,
          new_price: currentPrice,
          difference: currentPrice - item.price_at_add
        })
      }

      valid_items.push({
        cart_item_id: item.id,
        card,
        quantity: item.quantity,
        current_price: currentPrice,
        is_available: true
      })
    }

    return {
      valid_items,
      invalid_items,
      price_changes,
      quantity_adjustments
    }
  }

  /**
   * Check if merge should require user confirmation
   */
  async shouldPromptMerge(guestId: string, userId: string): Promise<boolean> {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Invalid user ID')
    }

    const guestCart = await this.getGuestCart(guestId)

    if (!guestCart || guestCart.items.length === 0) {
      return false // No guest cart or empty, no merge needed
    }

    // Check if guest cart was previously associated with this user
    if (guestCart.previous_user_id === userId) {
      return false // Auto-merge, same user
    }

    // Check freshness
    if (isCartFresh(guestCart.last_activity_at)) {
      return false // Auto-merge, cart is fresh
    }

    // Cart is stale and from unknown user - prompt
    return true
  }

  /**
   * Merge guest cart into user cart
   */
  async mergeGuestCart(guestId: string, userId: string, options: CartMergeOptions = {}): Promise<MergeReport> {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Invalid user ID')
    }

    const guestCart = await this.getGuestCart(guestId)

    if (!guestCart || guestCart.items.length === 0) {
      return {
        success: true,
        items_added: [],
        items_combined: [],
        items_removed: [],
        qty_adjusted: [],
        new_cart_version: 0
      }
    }

    // Get or create user cart
    const userCart = await this.getOrCreateCart(userId)
    const userCartWithItems = await this.getCartWithItems(userCart.id)

    const items_added: MergeAddedItem[] = []
    const items_combined: MergeCombinedItem[] = []
    const items_removed: MergeRemovedItem[] = []
    const qty_adjusted: MergeQtyAdjusted[] = []

    // Build a map of user cart items by card_id
    const userItemsByCard = new Map<string, CartItem & { card: Card }>()
    for (const item of userCartWithItems.items) {
      userItemsByCard.set(item.card_id, item)
    }

    // Warm price cache once before processing guest items
    if (!this._prices) {
      this._prices = await fetchPrices(this.supabase)
    }

    // Process each guest cart item — build batches, don't write per-item
    const itemsToInsert: Array<{
      cart_id: string
      card_id: string
      quantity: number
      price_at_add: number
      card_name_snapshot: string
      card_type_snapshot: string
      is_in_stock_snapshot: boolean
    }> = []
    const itemsToUpdate: Array<{ id: string; quantity: number }> = []

    for (const guestItem of guestCart.items) {
      const card = guestItem.card

      if (!card) {
        items_removed.push({
          card_name: guestItem.card_name_snapshot || 'Unknown Card',
          quantity: guestItem.quantity,
          reason: 'listing_removed'
        })
        continue
      }

      if (!card.is_in_stock) {
        items_removed.push({
          card_name: card.card_name,
          quantity: guestItem.quantity,
          reason: 'sold_out'
        })
        continue
      }

      const currentPrice = getCardPrice(this.effectiveFinish(card), this._prices)
      const existingUserItem = userItemsByCard.get(guestItem.card_id)

      if (existingUserItem) {
        const newQuantity = existingUserItem.quantity + guestItem.quantity
        items_combined.push({
          card_name: card.card_name,
          previous_quantity: existingUserItem.quantity,
          added_quantity: guestItem.quantity,
          new_quantity: newQuantity
        })
        if (!options.dry_run) {
          itemsToUpdate.push({ id: existingUserItem.id, quantity: newQuantity })
        }
        // Fix: update in-memory map so subsequent iterations for the same card accumulate correctly
        userItemsByCard.set(guestItem.card_id, { ...existingUserItem, quantity: newQuantity })
      } else {
        items_added.push({
          card_name: card.card_name,
          quantity: guestItem.quantity,
          price: currentPrice
        })
        if (!options.dry_run) {
          itemsToInsert.push({
            cart_id: userCart.id,
            card_id: guestItem.card_id,
            quantity: guestItem.quantity,
            price_at_add: currentPrice,
            card_name_snapshot: card.card_name,
            card_type_snapshot: card.card_type,
            is_in_stock_snapshot: card.is_in_stock
          })
        }
      }
    }

    // Batch-write all changes (replaces per-item DB calls)
    if (!options.dry_run) {
      if (itemsToInsert.length > 0) {
        await this.supabase.from('cart_items').insert(itemsToInsert)
      }
      if (itemsToUpdate.length > 0) {
        // Fix: use targeted UPDATE instead of upsert to avoid partial-column replacement
        await Promise.all(
          itemsToUpdate.map((u) =>
            this.supabase
              .from('cart_items')
              .update({ quantity: u.quantity })
              .eq('id', u.id)
              .eq('cart_id', userCart.id)
          )
        )
      }
      await this.supabase
        .from('carts')
        .update({
          merged_into_cart_id: userCart.id,
          previous_user_id: userId
        })
        .eq('id', guestCart.id)

      // Clear guest cart items and bundles
      await this.supabase.from('cart_items').delete().eq('cart_id', guestCart.id)

      // Merge guest cart bundles into user cart
      const guestBundles = await this.getCartBundles(guestCart.id)
      for (const guestBundle of guestBundles) {
        await this.supabase.from('cart_bundles').upsert(
          {
            cart_id: userCart.id,
            set_code: guestBundle.set_code,
            quantity: guestBundle.quantity
          },
          { onConflict: 'cart_id,set_code', ignoreDuplicates: false }
        )
      }
      await this.supabase.from('cart_bundles').delete().eq('cart_id', guestCart.id)

      // Record merge history
      await this.supabase.from('cart_merge_history').insert({
        target_cart_id: userCart.id,
        source_cart_id: guestCart.id,
        source_guest_id: guestId,
        user_id: userId,
        items_added: items_added.length,
        items_combined: items_combined.length,
        items_removed: items_removed.length,
        qty_adjusted: qty_adjusted.length,
        merge_details: { items_added, items_combined, items_removed, qty_adjusted }
      })
    }

    // Get final cart version
    const { data: finalCart } = await this.supabase.from('carts').select('version').eq('id', userCart.id).single()

    return {
      success: true,
      items_added,
      items_combined,
      items_removed,
      qty_adjusted,
      new_cart_version: finalCart?.version || 0
    }
  }

  /**
   * Convert guest cart to user cart on login (when no existing user cart)
   */
  async claimGuestCart(guestId: string, userId: string): Promise<Cart | null> {
    if (!guestId || typeof guestId !== 'string' || guestId.trim() === '') {
      throw new Error('Invalid guest token')
    }
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Invalid user ID')
    }

    const { data: guestCart } = await this.supabase
      .from('carts')
      .select('id')
      .eq('guest_id', guestId)
      .is('merged_into_cart_id', null)
      .maybeSingle()

    if (!guestCart) return null

    // Convert guest cart to user cart
    const { data: claimedCart, error } = await this.supabase
      .from('carts')
      .update({
        user_id: userId,
        guest_id: null,
        expires_at: null,
        previous_user_id: userId
      })
      .eq('id', guestCart.id)
      .select()
      .single()

    if (error) throw error

    return claimedCart as Cart
  }

  /**
   * Create checkout session with drift detection
   */
  async createCheckoutSession(
    cartId: string,
    userId: string
  ): Promise<{ session_id: string; expires_at: string } | { error: string }> {
    const cart = await this.getCartWithItems(cartId)

    if (!cart || cart.items.length === 0) {
      return { error: 'Cart is empty' }
    }

    // Validate cart first
    const validation = await this.validateCart(cartId)

    if (validation.invalid_items.length > 0) {
      return { error: 'Cart contains invalid items. Please review your cart.' }
    }

    const cartHash = generateCartHash(cart.items)
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000) // 30 minutes

    // Invalidate any existing active sessions
    await this.supabase
      .from('checkout_sessions')
      .update({ status: 'expired' })
      .eq('cart_id', cartId)
      .eq('status', 'active')

    const { data: session, error } = await this.supabase
      .from('checkout_sessions')
      .insert({
        cart_id: cartId,
        user_id: userId,
        cart_version_at_start: cart.version,
        cart_hash: cartHash,
        expires_at: expiresAt.toISOString()
      })
      .select()
      .single()

    if (error) {
      return { error: error.message }
    }

    return {
      session_id: session.id,
      expires_at: session.expires_at
    }
  }

  /**
   * Validate checkout session (check for drift)
   */
  async validateCheckoutSession(
    sessionId: string
  ): Promise<{ valid: boolean; reason?: string; needs_refresh?: boolean }> {
    const { data: session, error } = await this.supabase
      .from('checkout_sessions')
      .select('id, status, expires_at, cart_id, cart_version_at_start, cart_hash')
      .eq('id', sessionId)
      .single()

    if (error || !session) {
      return { valid: false, reason: 'Session not found' }
    }

    if (session.status !== 'active') {
      return { valid: false, reason: `Session is ${session.status}` }
    }

    if (new Date(session.expires_at) < new Date()) {
      await this.supabase.from('checkout_sessions').update({ status: 'expired' }).eq('id', sessionId)
      return { valid: false, reason: 'Session expired', needs_refresh: true }
    }

    // Check for cart drift
    const cart = await this.getCartWithItems(session.cart_id)
    const currentHash = generateCartHash(cart.items)

    if (cart.version !== session.cart_version_at_start || currentHash !== session.cart_hash) {
      await this.supabase.from('checkout_sessions').update({ status: 'invalidated' }).eq('id', sessionId)
      return { valid: false, reason: 'Cart was modified', needs_refresh: true }
    }

    return { valid: true }
  }

  /**
   * Complete checkout session
   */
  async completeCheckoutSession(sessionId: string): Promise<void> {
    await this.supabase
      .from('checkout_sessions')
      .update({
        status: 'completed',
        completed_at: new Date().toISOString()
      })
      .eq('id', sessionId)
  }

  /**
   * Merge an order into a cart using identity-based matching
   *
   * This resolves order items by card identity rather than card_id/serial,
   * allowing correct merging even after inventory resyncs that change serial numbers.
   *
   * @param orderId - The order to merge
   * @param targetCartId - The cart to merge into
   * @param options - Merge options (dry_run, etc)
   * @returns MergeReport with details of added/combined/removed items
   */
  async mergeOrderIntoCart(
    orderId: string,
    targetCartId: string,
    options: CartMergeOptions = {}
  ): Promise<MergeReport> {
    // Fetch order with items
    const { data: order, error: orderError } = await this.supabase
      .from('orders')
      .select(
        `
        id,
        order_items (
          id,
          card_id,
          card_serial,
          card_name,
          card_type,
          quantity,
          set_code,
          collector_number,
          is_foil,
          is_etched,
          language
        )
      `
      )
      .eq('id', orderId)
      .single()

    if (orderError || !order) {
      throw new Error('Order not found')
    }

    // Get target cart with items
    const targetCart = await this.getCartWithItems(targetCartId)

    const items_added: MergeAddedItem[] = []
    const items_combined: MergeCombinedItem[] = []
    const items_removed: MergeRemovedItem[] = []
    const qty_adjusted: MergeQtyAdjusted[] = []

    // Build map of current cart items by card_id for quick lookup
    const cartItemsByCardId = new Map<string, CartItem & { card: Card }>()
    for (const item of targetCart.items) {
      cartItemsByCardId.set(item.card_id, item)
    }

    // Collect all inserts and updates, then batch-write after the loop
    const itemsToInsert: Array<{
      cart_id: string
      card_id: string
      quantity: number
      price_at_add: number
      card_name_snapshot: string
      card_type_snapshot: string
      is_in_stock_snapshot: boolean
    }> = []
    const itemsToUpdate: Array<{ id: string; quantity: number }> = []

    // Pre-warm price cache and run all identity lookups in parallel (replaces sequential per-item queries)
    await this.getPrice('Normal')

    logger.info(
      { orderId, targetCartId, itemCount: order.order_items.length },
      '[merge] starting card lookups for order items'
    )

    // Primary lookup: by card_serial (stable physical card ID, never changes on resync).
    // Fallback: identity-based matching for order items that predate card_serial storage.
    const serialsToFetch = order.order_items.map((i) => i.card_serial).filter((s): s is string => !!s)

    // Batch-fetch all cards by serial in one query
    const serialCardMap = new Map<string, CardWithIdentity>()
    if (serialsToFetch.length > 0) {
      const { data: serialCards } = await this.supabase
        .from('cards')
        .select(
          'id, serial, card_name, set_code, collector_number, is_foil, is_etched, language, is_in_stock, card_type, is_misprint'
        )
        .in('serial', serialsToFetch)

      for (const c of serialCards ?? []) {
        serialCardMap.set(c.serial, c as CardWithIdentity)
      }
    }

    // Identity-based fallback for items without card_serial
    const itemsNeedingIdentityLookup = order.order_items.filter((i) => !i.card_serial)
    const identityResults = await Promise.all(
      itemsNeedingIdentityLookup.map((orderItem) => {
        const identity: CardIdentity = {
          set_code: orderItem.set_code || null,
          collector_number: orderItem.collector_number || null,
          card_name: orderItem.card_name,
          card_type: orderItem.card_type || 'Normal',
          is_foil: orderItem.is_foil || false,
          is_etched: orderItem.is_etched || false,
          language: orderItem.language || 'en',
          is_misprint: false
        }
        logger.info(
          { card_name: orderItem.card_name, identity },
          '[merge] identity constructed for order item (no serial)'
        )
        return findCardsByIdentity(this.supabase, identity)
      })
    )
    const identityResultMap = new Map<string, CardWithIdentity[]>()
    itemsNeedingIdentityLookup.forEach((item, idx) => {
      identityResultMap.set(item.id, identityResults[idx] ?? [])
    })

    for (let _i = 0; _i < order.order_items.length; _i++) {
      const orderItem = order.order_items[_i]!

      // Resolve the current card: serial lookup first, identity fallback second
      let currentCard: CardWithIdentity | undefined
      if (orderItem.card_serial) {
        const bySerial = serialCardMap.get(orderItem.card_serial)
        if (bySerial) {
          if (!bySerial.is_in_stock) {
            logger.warn(
              { card_name: orderItem.card_name, serial: orderItem.card_serial },
              '[merge] card found by serial but is OOS — dropping'
            )
            items_removed.push({
              card_name: orderItem.card_name,
              quantity: orderItem.quantity || 1,
              reason: 'sold_out'
            })
            continue
          }
          currentCard = bySerial
          logger.info(
            { card_name: orderItem.card_name, serial: orderItem.card_serial, matched_id: bySerial.id },
            '[merge] match found by serial'
          )
        } else {
          logger.warn(
            { card_name: orderItem.card_name, serial: orderItem.card_serial },
            '[merge] serial not found in DB — card may have been removed from inventory'
          )
          items_removed.push({ card_name: orderItem.card_name, quantity: orderItem.quantity || 1, reason: 'sold_out' })
          continue
        }
      } else {
        // Legacy path: no card_serial stored, use identity matching
        const matchingCards = identityResultMap.get(orderItem.id) ?? []

        if (matchingCards.length === 0) {
          logger.warn(
            {
              card_name: orderItem.card_name,
              set_code: orderItem.set_code,
              collector_number: orderItem.collector_number,
              is_foil: orderItem.is_foil,
              is_etched: orderItem.is_etched,
              language: orderItem.language
            },
            '[merge] NO MATCH via identity — item will be dropped (sold_out)'
          )
          items_removed.push({
            card_name: orderItem.card_name,
            quantity: orderItem.quantity || 1,
            reason: 'sold_out'
          })
          continue
        }
        currentCard = matchingCards[0]
        if (!currentCard) {
          items_removed.push({ card_name: orderItem.card_name, quantity: orderItem.quantity || 1, reason: 'sold_out' })
          continue
        }
        logger.info(
          {
            card_name: orderItem.card_name,
            matched_id: currentCard.id,
            matched_serial: currentCard.serial,
            is_in_stock: currentCard.is_in_stock,
            total_matches: matchingCards.length
          },
          '[merge] match found via identity (legacy)'
        )
      }

      // Check if this card is already in cart
      const existingCartItem = cartItemsByCardId.get(currentCard.id)
      const requestedQty = orderItem.quantity || 1
      const currentPrice = await this.getPrice(currentCard.card_type || 'Normal')

      if (existingCartItem) {
        const newQuantity = existingCartItem.quantity + requestedQty
        items_combined.push({
          card_name: currentCard.card_name,
          previous_quantity: existingCartItem.quantity,
          added_quantity: requestedQty,
          new_quantity: newQuantity
        })
        if (!options.dry_run) {
          itemsToUpdate.push({ id: existingCartItem.id, quantity: newQuantity })
        }
        // Fix: update in-memory map so subsequent iterations for the same card accumulate correctly
        cartItemsByCardId.set(currentCard.id, { ...existingCartItem, quantity: newQuantity })
      } else {
        items_added.push({
          card_name: currentCard.card_name,
          quantity: requestedQty,
          price: currentPrice
        })
        if (!options.dry_run) {
          itemsToInsert.push({
            cart_id: targetCartId,
            card_id: currentCard.id,
            quantity: requestedQty,
            price_at_add: currentPrice,
            card_name_snapshot: currentCard.card_name,
            card_type_snapshot: currentCard.card_type ?? 'Normal',
            is_in_stock_snapshot: true
          })
        }
      }
    }

    // Batch-write all changes (replaces per-item DB calls)
    if (!options.dry_run) {
      if (itemsToInsert.length > 0) {
        await this.supabase.from('cart_items').insert(itemsToInsert)
      }
      if (itemsToUpdate.length > 0) {
        // Fix: use targeted UPDATE instead of upsert to avoid partial-column replacement
        await Promise.all(
          itemsToUpdate.map((u) =>
            this.supabase
              .from('cart_items')
              .update({ quantity: u.quantity })
              .eq('id', u.id)
          )
        )
      }
    }

    // Get final cart version
    let new_cart_version = 0
    if (!options.dry_run) {
      const { data: finalCart } = await this.supabase.from('carts').select('version').eq('id', targetCartId).single()
      new_cart_version = finalCart?.version || 0
    }

    logger.info(
      {
        orderId,
        targetCartId,
        items_added: items_added.length,
        items_combined: items_combined.length,
        items_removed: items_removed.length,
        removed_names: items_removed.map((i) => i.card_name)
      },
      '[merge] completed'
    )

    return {
      success: true,
      items_added,
      items_combined,
      items_removed,
      qty_adjusted,
      new_cart_version
    }
  }

  // ─── Bundle Methods ────────────────────────────────────────────────────────

  /**
   * Get all bundles for a cart with joined set data
   */
  async getCartBundles(cartId: string): Promise<CartBundle[]> {
    const { data, error } = await this.supabase
      .from('cart_bundles')
      .select('id, cart_id, set_code, quantity, added_at, updated_at, set:sets(set_code, set_name, price)')
      .eq('cart_id', cartId)
      .order('added_at', { ascending: true })

    if (error) {
      logger.error({ error, cartId }, 'Error fetching cart bundles')
      return []
    }

    return (data ?? []).map((row) => ({
      id: row.id,
      cart_id: row.cart_id,
      set_code: row.set_code,
      quantity: row.quantity,
      added_at: row.added_at,
      updated_at: row.updated_at,
      set: Array.isArray(row.set)
        ? (row.set[0] as { set_code: string; set_name: string; price: number | null } ?? { set_code: row.set_code, set_name: row.set_code, price: null })
        : (row.set as { set_code: string; set_name: string; price: number | null } ?? { set_code: row.set_code, set_name: row.set_code, price: null })
    }))
  }

  /**
   * Add a set bundle to cart (upsert — increments quantity if already present)
   */
  async addBundle(
    cartId: string,
    setCode: string,
    quantity: number
  ): Promise<{ success: boolean; bundles: CartBundle[]; error?: string }> {
    // Verify set exists
    const { data: set, error: setError } = await this.supabase
      .from('sets')
      .select('set_code, set_name, price')
      .eq('set_code', setCode)
      .single()

    if (setError || !set) {
      return { success: false, bundles: [], error: 'Set not found' }
    }

    // Check if bundle already in cart — if so increment; otherwise insert
    const { data: existing } = await this.supabase
      .from('cart_bundles')
      .select('id, quantity')
      .eq('cart_id', cartId)
      .eq('set_code', setCode)
      .maybeSingle()

    if (existing) {
      const { error: updateError } = await this.supabase
        .from('cart_bundles')
        .update({ quantity: existing.quantity + quantity })
        .eq('id', existing.id)
        .eq('cart_id', cartId)

      if (updateError) return { success: false, bundles: [], error: updateError.message }
    } else {
      const { error: insertError } = await this.supabase
        .from('cart_bundles')
        .insert({ cart_id: cartId, set_code: setCode, quantity })

      if (insertError) return { success: false, bundles: [], error: insertError.message }
    }

    const bundles = await this.getCartBundles(cartId)
    return { success: true, bundles }
  }

  /**
   * Update bundle quantity (quantity <= 0 removes the bundle)
   */
  async updateBundleQuantity(
    cartId: string,
    bundleId: string,
    quantity: number
  ): Promise<{ success: boolean; bundles: CartBundle[]; error?: string }> {
    if (quantity <= 0) {
      return this.removeBundleItem(cartId, bundleId)
    }

    const { error } = await this.supabase
      .from('cart_bundles')
      .update({ quantity })
      .eq('id', bundleId)
      .eq('cart_id', cartId)

    if (error) return { success: false, bundles: [], error: error.message }

    const bundles = await this.getCartBundles(cartId)
    return { success: true, bundles }
  }

  /**
   * Remove a bundle from cart
   */
  async removeBundleItem(
    cartId: string,
    bundleId: string
  ): Promise<{ success: boolean; bundles: CartBundle[]; error?: string }> {
    const { error } = await this.supabase
      .from('cart_bundles')
      .delete()
      .eq('id', bundleId)
      .eq('cart_id', cartId)

    if (error) return { success: false, bundles: [], error: error.message }

    const bundles = await this.getCartBundles(cartId)
    return { success: true, bundles }
  }
}
