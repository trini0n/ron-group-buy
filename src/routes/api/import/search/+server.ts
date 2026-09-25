import { json, error } from '@sveltejs/kit'
import type { RequestHandler } from './$types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { LRUCache } from 'lru-cache'
import { logger } from '$lib/server/logger'
import { isFoil, sortMatches, type CardMatch } from '$lib/server/search-utils'
import { createRateLimiter, getClientIp } from '$lib/server/rate-limiter'

interface DeckCard {
  quantity: number
  name: string
  set?: string
  collectorNumber?: string
  boardType?: string
  typeLine?: string
  foil?: boolean
}

interface SearchResult {
  requestedCard: DeckCard
  exactMatch: CardMatch | null
  alternatives: CardMatch[]
  selected: CardMatch | null
  isMisprinted?: boolean
}

// LRU cache for card data
const CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

const CARD_CACHE = new LRUCache<string, CardMatch[]>({
  max: 10000, // Maximum 10,000 entries
  ttl: CACHE_TTL_MS,
  updateAgeOnGet: true, // Refresh TTL on access
  updateAgeOnHas: false
})

function getCacheKey(name: string): string {
  return name.toLowerCase().trim()
}

function getFromCache(name: string): CardMatch[] | null {
  const key = getCacheKey(name)
  return CARD_CACHE.get(key) ?? null
}

function setInCache(name: string, cards: CardMatch[]): void {
  const key = getCacheKey(name)
  CARD_CACHE.set(key, cards)
}

const CARD_SELECT_COLUMNS =
  'id, serial, card_name, set_code, set_name, collector_number, card_type, foil_type, is_in_stock, scryfall_id, type_line, language, is_misprint'

// Rate limiter: 30 requests/min per IP — runs Supabase queries, limit prevents cost amplification
const searchLimiter = createRateLimiter({ limit: 30, windowMs: 60_000 })

export const POST: RequestHandler = async ({ request, locals }) => {
  const { limited } = searchLimiter(getClientIp(request))
  if (limited) {
    throw error(429, 'Too many requests — please wait before searching again')
  }

  const { cards } = (await request.json()) as { cards: DeckCard[] }

  if (!cards || !Array.isArray(cards)) {
    return json({ error: 'Invalid cards array' }, { status: 400 })
  }

  const supabase = locals.supabase

  // Search all cards in parallel (massive speedup from sequential)
  const results = await parallelSearchCards(supabase, cards)

  return json(results)
}

async function searchSingleCard(supabase: SupabaseClient, card: DeckCard): Promise<SearchResult> {
  const nameParts = card.name.split(' // ')
  const primaryName = nameParts[0]?.trim() || card.name
  const cacheKey = getCacheKey(primaryName)

  // Check cache first
  let allMatches = getFromCache(primaryName)

  if (!allMatches) {
    // Query for all cards matching this name
    // Use separate queries to avoid issues with special characters in OR syntax

    // Query 1: Exact card_name match
    const { data: exactMatches, error: exactErr } = await supabase
      .from('cards')
      .select(CARD_SELECT_COLUMNS + ', flavor_name')
      .ilike('card_name', primaryName)
      .order('is_in_stock', { ascending: false })
      .limit(100)
    if (exactErr) {
      logger.error({ error: exactErr }, 'Search query (exact) failed')
      throw error(500, 'Search unavailable')
    }

    // Query 2: Flavor name match
    const { data: flavorMatches, error: flavorErr } = await supabase
      .from('cards')
      .select(CARD_SELECT_COLUMNS + ', flavor_name')
      .ilike('flavor_name', primaryName)
      .order('is_in_stock', { ascending: false })
      .limit(100)
    if (flavorErr) {
      logger.error({ error: flavorErr }, 'Search query (flavor) failed')
      throw error(500, 'Search unavailable')
    }

    // Query 3: Double-faced card match (card_name starts with "primaryName // ")
    const { data: doubleFacedMatches, error: doubleFacedErr } = await supabase
      .from('cards')
      .select(CARD_SELECT_COLUMNS + ', flavor_name')
      .ilike('card_name', `${primaryName} // %`)
      .order('is_in_stock', { ascending: false })
      .limit(100)
    if (doubleFacedErr) {
      logger.error({ error: doubleFacedErr }, 'Search query (double-faced) failed')
      throw error(500, 'Search unavailable')
    }

    // Combine results and deduplicate by ID
    const allResults = [...(exactMatches || []), ...(flavorMatches || []), ...(doubleFacedMatches || [])]

    // Deduplicate by card ID
    const seen = new Set<string>()
    allMatches = allResults.filter((card: any) => {
      if (seen.has(card.id)) return false
      seen.add(card.id)
      return true
    }) as unknown as CardMatch[]

    // If we found matches via flavor_name, expand to include ALL variants of the canonical card
    if (allMatches && allMatches.length > 0) {
      const firstMatch = allMatches[0] as any
      // Check if this was a flavor name match (searched name doesn't match card_name)
      if (firstMatch.card_name.toLowerCase() !== primaryName.toLowerCase()) {
        // This was a flavor name match - fetch all variants of the canonical card
        const canonicalName = firstMatch.card_name
        const { data: allVariants } = await supabase
          .from('cards')
          .select(CARD_SELECT_COLUMNS + ', flavor_name')
          .ilike('card_name', canonicalName)
          .order('is_in_stock', { ascending: false })
          .limit(100)

        // Use all variants instead of just the flavor match
        if (allVariants && allVariants.length > 0) {
          allMatches = allVariants as unknown as CardMatch[]
        }
      }
    }

    setInCache(primaryName, allMatches || [])
  }

  // Ensure allMatches is never null
  if (!allMatches) {
    allMatches = []
  }

  // Misprint exclusion: filter out misprint cards by default
  // Edge case: if ALL matches are misprint, keep them and flag the result with isMisprinted=true
  let isMisprinted = false
  const nonMisprintMatches = allMatches.filter((m) => !m.is_misprint)
  if (nonMisprintMatches.length === 0 && allMatches.length > 0) {
    isMisprinted = true
  } else {
    allMatches = nonMisprintMatches
  }

  let exactMatch: CardMatch | null = null
  let alternatives: CardMatch[] = []

  // Sort by stock and foil preference
  const sorted = sortMatches(allMatches, card.foil)

  // Try to find exact match by set + collector number
  if (card.set && card.collectorNumber) {
    exactMatch =
      sorted.find(
        (m) => m.set_code?.toLowerCase() === card.set?.toLowerCase() && m.collector_number === card.collectorNumber
      ) ?? null
  }

  // Fallback: match by set only
  if (!exactMatch && card.set) {
    exactMatch = sorted.find((m) => m.set_code?.toLowerCase() === card.set?.toLowerCase()) ?? null
  }

  // Fallback: first available match
  if (!exactMatch && sorted.length > 0) {
    const firstMatch = sorted[0]
    exactMatch = firstMatch ?? null
  }

  // Build alternatives (exclude exact match)
  alternatives = sorted.filter((m) => m.id !== exactMatch?.id).slice(0, 50)

  // Populate typeLine from match if not present
  const updatedCard = { ...card }
  const firstAlt = alternatives[0]
  if (!updatedCard.typeLine && (exactMatch?.type_line || firstAlt?.type_line)) {
    updatedCard.typeLine = exactMatch?.type_line || firstAlt?.type_line || undefined
  }

  return {
    requestedCard: updatedCard,
    exactMatch,
    alternatives,
    selected: null,
    ...(isMisprinted ? { isMisprinted: true } : {})
  }
}

async function parallelSearchCards(supabase: SupabaseClient, cards: DeckCard[]): Promise<SearchResult[]> {
  // Deduplicate by card name to reduce DB queries.
  // Cards with the same name but different set/collector (e.g. 3 Sol Rings
  // from SLD #2783, SLD #2560, CMM #703) share one DB query but each gets
  // its own exact-match resolution below.
  const uniqueCards = new Map<string, DeckCard>()
  const cardIndexMap = new Map<string, number[]>()

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]
    if (!card) continue
    const nameParts = card.name.split(' // ')
    const primaryName = nameParts[0]?.trim() || card.name
    const key = getCacheKey(primaryName)

    if (!uniqueCards.has(key)) {
      uniqueCards.set(key, card)
      cardIndexMap.set(key, [])
    }
    const indices = cardIndexMap.get(key)
    if (indices) {
      indices.push(i)
    }
  }

  // Search unique cards in parallel
  const uniqueCardsArray = Array.from(uniqueCards.values())
  const uniqueResults = await Promise.all(uniqueCardsArray.map((card) => searchSingleCard(supabase, card)))

  // Map results back to original card order.
  // When multiple originals share the same name (e.g. 3 Sol Rings), each
  // needs its own exact-match picked from the shared allMatches pool using
  // that original card's set + collectorNumber.
  const results: SearchResult[] = new Array(cards.length)

  for (let i = 0; i < uniqueCardsArray.length; i++) {
    const card = uniqueCardsArray[i]
    if (!card) continue
    const nameParts = card.name.split(' // ')
    const primaryName = nameParts[0]?.trim() || card.name
    const key = getCacheKey(primaryName)
    const indices = cardIndexMap.get(key)
    const result = uniqueResults[i]
    if (!indices || !result) continue

    for (const idx of indices) {
      const originalCard = cards[idx]
      if (!originalCard) continue

      // If this original card has the same set+collector as the one that
      // was searched, reuse the result directly (common single-entry case).
      const sameVariant =
        (!originalCard.set || originalCard.set?.toLowerCase() === card.set?.toLowerCase()) &&
        (!originalCard.collectorNumber || originalCard.collectorNumber === card.collectorNumber)

      if (sameVariant) {
        results[idx] = {
          ...result,
          requestedCard: { ...originalCard, typeLine: result.requestedCard.typeLine }
        }
      } else {
        // Different set/collector — re-pick exactMatch from the shared
        // alternatives pool (which includes all variants of this card name).
        const allOptions = [
          ...(result.exactMatch ? [result.exactMatch] : []),
          ...result.alternatives
        ]
        const sorted = sortMatches(allOptions, originalCard.foil)

        let exactMatch: CardMatch | null = null

        // Try set + collector number
        if (originalCard.set && originalCard.collectorNumber) {
          exactMatch =
            sorted.find(
              (m) =>
                m.set_code?.toLowerCase() === originalCard.set?.toLowerCase() &&
                m.collector_number === originalCard.collectorNumber
            ) ?? null
        }

        // Fallback: match by set only
        if (!exactMatch && originalCard.set) {
          exactMatch =
            sorted.find((m) => m.set_code?.toLowerCase() === originalCard.set?.toLowerCase()) ?? null
        }

        // Fallback: first available
        if (!exactMatch && sorted.length > 0) {
          exactMatch = sorted[0] ?? null
        }

        const alternatives = sorted.filter((m) => m.id !== exactMatch?.id).slice(0, 50)

        results[idx] = {
          requestedCard: {
            ...originalCard,
            typeLine: result.requestedCard.typeLine
          },
          exactMatch,
          alternatives,
          selected: null,
          ...(result.isMisprinted ? { isMisprinted: true } : {})
        }
      }
    }
  }

  return results
}
