import { describe, it, expect, vi, beforeEach } from 'vitest'
import { POST } from '../+server'

// Mock SvelteKit functions
vi.mock('@sveltejs/kit', () => ({
  json: vi.fn((data, init) => ({
    ...data,
    status: init?.status ?? 200
  })),
  error: vi.fn((status, message) => {
    const err = new Error(message)
    ;(err as any).status = status
    throw err
  })
}))

// Mock server logger
vi.mock('$lib/server/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

// Mock admin client
vi.mock('$lib/server/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn().mockReturnValue({
      insert: vi.fn().mockResolvedValue({ error: null }),
      update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) })
    })
  }))
}))

// Mock pricing helper — returns controlled card pricing
vi.mock('$lib/server/pricing', () => ({
  fetchPrices: vi.fn().mockResolvedValue({
    Normal: 1.25,
    Holo: 1.25,
    Foil: 1.5,
    'Galaxy Foil': 1.5,
    'Surge Foil': 1.5,
    'Raised Foil': 3.0,
    Serialized: 2.5,
    'Normal Misprint': 0.7,
    'Holo Misprint': 0.7,
    'Foil Misprint': 0.7
  }),
  FALLBACK_PRICES: {
    Normal: 1.25,
    Holo: 1.25,
    Foil: 1.5,
    'Galaxy Foil': 1.5,
    'Surge Foil': 1.5,
    'Raised Foil': 3.0,
    Serialized: 2.5,
    'Normal Misprint': 0.7,
    'Holo Misprint': 0.7,
    'Foil Misprint': 0.7
  }
}))

// Mock user-profile helper
vi.mock('$lib/server/user-profile', () => ({
  ensureUserRow: vi.fn().mockResolvedValue(undefined)
}))

// Mock cart-service
vi.mock('$lib/server/cart-service', () => ({
  CartService: vi.fn().mockImplementation(() => ({
    validateCheckoutSession: vi.fn().mockResolvedValue({ valid: true })
  }))
}))

/**
 * Builds a chainable Supabase mock tailored for the POST /api/orders flow.
 */
function buildSupabaseMock(overrides: {
  user?: any
  groupBuy?: any
  existingOrder?: any
  address?: any
  cards?: any[]
  rpcResult?: any
  rpcError?: any
  existingOrderItems?: any[]
} = {}) {
  const rpcMock = vi.fn().mockImplementation((fnName: string, args: any) => {
    if (overrides.rpcError) {
      return Promise.resolve({ data: null, error: overrides.rpcError })
    }
    return Promise.resolve({
      data: overrides.rpcResult ?? {
        order_id: 'order-uuid-123',
        order_number: args?.p_order_number ?? 'ORD-MOCK-123'
      },
      error: null
    })
  })

  const fromMock = vi.fn((table: string) => {
    if (table === 'users') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: overrides.user !== undefined
                ? overrides.user
                : { discord_id: '123456789', discord_username: 'testuser' },
              error: null
            })
          })
        }),
        update: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null })
        })
      }
    }

    if (table === 'group_buy_config') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: overrides.groupBuy !== undefined
                ? overrides.groupBuy
                : {
                    id: 'gb-active-1',
                    closes_at: new Date(Date.now() + 86400000).toISOString()
                  },
              error: null
            })
          })
        })
      }
    }

    if (table === 'orders') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: overrides.existingOrder ?? null,
                  error: null
                })
              })
            })
          })
        }),
        update: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null })
        })
      }
    }

    if (table === 'addresses') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: overrides.address !== undefined
                  ? overrides.address
                  : {
                      id: 'addr-1',
                      user_id: 'user-1',
                      name: 'Test Buyer',
                      line1: '123 Main St',
                      city: 'Card City',
                      state: 'CA',
                      postal_code: '90210',
                      country: 'US',
                      phone_number: '+15551234567'
                    },
                error: null
              })
            })
          })
        }),
        update: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null })
        }),
        insert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: overrides.address ?? {
                id: 'new-addr-id',
                user_id: 'user-1',
                name: 'New Buyer',
                line1: '456 Side St',
                city: 'Card City',
                postal_code: '90210',
                country: 'US',
                phone_number: '+15551234567'
              },
              error: null
            })
          })
        })
      }
    }

    if (table === 'cards') {
      return {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockResolvedValue({
            data: overrides.cards ?? [
              {
                id: 'card-1',
                card_type: 'Normal',
                foil_type: null,
                is_misprint: false
              }
            ],
            error: null
          })
        })
      }
    }

    if (table === 'card_type_pricing') {
      return {
        select: vi.fn().mockResolvedValue({
          data: [
            { card_type: 'Normal', price: 1.25 },
            { card_type: 'Foil', price: 1.5 },
            { card_type: 'Raised Foil', price: 3.0 },
            { card_type: 'Normal Misprint', price: 0.7 }
          ],
          error: null
        })
      }
    }

    if (table === 'order_items') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({
            data: overrides.existingOrderItems ?? [],
            error: null
          })
        }),
        insert: vi.fn().mockResolvedValue({ error: null }),
        update: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null })
        })
      }
    }

    if (table === 'sets') {
      return {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockResolvedValue({
            data: [],
            error: null
          })
        })
      }
    }

    return {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      insert: vi.fn().mockResolvedValue({ error: null }),
      update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) })
    }
  })

  return {
    from: fromMock,
    rpc: rpcMock
  }
}

describe('POST /api/orders (Core & Security)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const validOrderPayload = {
    addressId: 'addr-1',
    phoneNumber: '+15551234567',
    paypalEmail: 'buyer@example.com',
    items: [
      {
        cardId: 'card-1',
        serial: 'N-001',
        name: 'Black Lotus',
        cardType: 'Normal',
        quantity: 2,
        unitPrice: 0.05 // Client-supplied manipulated price
      }
    ]
  }

  describe('Finding 6: Server-side Price Resolution', () => {
    it('resolves item price from server card pricing, overriding client-supplied unitPrice', async () => {
      const mockSupabase = buildSupabaseMock({
        cards: [
          {
            id: 'card-1',
            card_type: 'Normal',
            foil_type: null,
            is_misprint: false
          }
        ]
      })

      const mockRequest = {
        json: vi.fn().mockResolvedValue(validOrderPayload)
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: mockSupabase
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any

      expect(result).toHaveProperty('orderId')
      expect(mockSupabase.rpc).toHaveBeenCalledWith(
        'create_order_with_items',
        expect.objectContaining({
          p_items: expect.arrayContaining([
            expect.objectContaining({
              card_id: 'card-1',
              // Server-resolved price for Normal is 1.25, NOT the client's 0.05
              unit_price: 1.25
            })
          ])
        })
      )
    })

    it('resolves price using server-side finish/foil_type rather than client cardType', async () => {
      const mockSupabase = buildSupabaseMock({
        cards: [
          {
            id: 'card-foil-special',
            card_type: 'Normal',
            foil_type: 'Raised Foil',
            is_misprint: false
          }
        ]
      })

      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [
            {
              cardId: 'card-foil-special',
              serial: 'F-001',
              name: 'Sol Ring',
              cardType: 'Normal', // Client claims Normal ($1.25)
              quantity: 1,
              unitPrice: 1.25
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: mockSupabase
      }

      await POST({ request: mockRequest, locals: mockLocals } as any)

      expect(mockSupabase.rpc).toHaveBeenCalledWith(
        'create_order_with_items',
        expect.objectContaining({
          p_items: [
            expect.objectContaining({
              card_id: 'card-foil-special',
              // Raised Foil server price is $3.00
              unit_price: 3.0
            })
          ]
        })
      )
    })

    it('overrides client-supplied cardType with verified server card_type in rpc payload', async () => {
      const mockSupabase = buildSupabaseMock({
        cards: [
          {
            id: 'card-1',
            card_type: 'Normal',
            foil_type: null,
            is_misprint: false
          }
        ]
      })

      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [
            {
              cardId: 'card-1',
              serial: 'N-001',
              name: 'Mox Sapphire',
              cardType: 'SpoofedType', // Client sends invalid or modified type
              quantity: 1,
              unitPrice: 1.25
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: mockSupabase
      }

      await POST({ request: mockRequest, locals: mockLocals } as any)

      expect(mockSupabase.rpc).toHaveBeenCalledWith(
        'create_order_with_items',
        expect.objectContaining({
          p_items: [
            expect.objectContaining({
              card_id: 'card-1',
              card_type: 'Normal' // Overridden by DB card_type
            })
          ]
        })
      )
    })
  })

  describe('Finding 10: Order Number Generation', () => {
    it('generates an order number starting with ORD- prefix', async () => {
      const mockSupabase = buildSupabaseMock()
      const mockRequest = { json: vi.fn().mockResolvedValue(validOrderPayload) }
      const mockLocals = { user: { id: 'user-1' }, supabase: mockSupabase }

      await POST({ request: mockRequest, locals: mockLocals } as any)

      expect(mockSupabase.rpc).toHaveBeenCalledWith('create_order_with_items', expect.any(Object))
      const rpcArgs = mockSupabase.rpc.mock.calls[0]![1]
      expect(rpcArgs.p_order_number).toMatch(/^ORD-[A-Z0-9]+-[A-Z0-9-]+$/i)
    })

    it('does not use Math.random for order number generation (Finding 10 - requires crypto randomness)', async () => {
      const mathRandomSpy = vi.spyOn(Math, 'random')
      const mockSupabase = buildSupabaseMock()
      const mockRequest = { json: vi.fn().mockResolvedValue(validOrderPayload) }
      const mockLocals = { user: { id: 'user-1' }, supabase: mockSupabase }

      await POST({ request: mockRequest, locals: mockLocals } as any)

      // Finding 10 replaces Math.random() with cryptographically secure randomUUID
      expect(mathRandomSpy).not.toHaveBeenCalled()
    })

    it('generates order number with sufficient cryptographic entropy (length >= 8 suffix)', async () => {
      const mockSupabase = buildSupabaseMock()
      const mockRequest = { json: vi.fn().mockResolvedValue(validOrderPayload) }
      const mockLocals = { user: { id: 'user-1' }, supabase: mockSupabase }

      await POST({ request: mockRequest, locals: mockLocals } as any)

      const rpcArgs = mockSupabase.rpc.mock.calls[0]![1]
      const parts = rpcArgs.p_order_number.split('-')
      expect(parts[0]).toBe('ORD')
      const randomSuffix = parts.slice(2).join('-')
      // Secure random UUID component should be longer than legacy 4-char Math.random slice
      expect(randomSuffix.length).toBeGreaterThanOrEqual(8)
    })
  })

  describe('Zod & Payload Validation', () => {
    it('rejects order with empty items and empty bundles', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [],
          bundles: []
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any
      expect(result.status).toBe(400)
      expect(result.error).toBe('Cart is empty')
    })

    it('rejects order item with missing cardId', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [
            {
              // cardId missing
              serial: 'N-001',
              name: 'Black Lotus',
              cardType: 'Normal',
              quantity: 1,
              unitPrice: 1.25
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any
      expect(result.status).toBe(400)
      expect(result.error).toBe('Invalid request body')
      expect(result.issues.some((i: any) => i.path.includes('cardId'))).toBe(true)
    })

    it('rejects order item with non-positive quantity', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [
            {
              cardId: 'card-1',
              serial: 'N-001',
              name: 'Black Lotus',
              cardType: 'Normal',
              quantity: 0, // Must be >= 1
              unitPrice: 1.25
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any
      expect(result.status).toBe(400)
      expect(result.error).toBe('Invalid request body')
      expect(result.issues.some((i: any) => i.path.includes('quantity'))).toBe(true)
    })

    it('rejects order item with missing required name', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          items: [
            {
              cardId: 'card-1',
              serial: 'N-001',
              cardType: 'Normal',
              quantity: 1,
              unitPrice: 1.25
              // name missing
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any
      expect(result.status).toBe(400)
      expect(result.error).toBe('Invalid request body')
      expect(result.issues.some((i: any) => i.path.includes('name'))).toBe(true)
    })

    it('rejects bundle with quantity exceeding maximum of 99', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          ...validOrderPayload,
          bundles: [
            {
              setCode: 'MH2',
              quantity: 100 // max is 99
            }
          ]
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      const result = (await POST({ request: mockRequest, locals: mockLocals } as any)) as any
      expect(result.status).toBe(400)
      expect(result.error).toBe('Invalid request body')
      expect(result.issues.some((i: any) => i.path.includes('bundles'))).toBe(true)
    })

    it('throws 400 when no address (neither addressId nor newAddress) is provided', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({
          phoneNumber: '+15551234567',
          paypalEmail: 'buyer@example.com',
          items: validOrderPayload.items
          // addressId and newAddress missing
        })
      }

      const mockLocals = {
        user: { id: 'user-1' },
        supabase: buildSupabaseMock()
      }

      await expect(POST({ request: mockRequest, locals: mockLocals } as any)).rejects.toMatchObject({
        status: 400,
        message: 'No address provided'
      })
    })

    it('throws 401 when user is not authenticated', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue(validOrderPayload)
      }

      const mockLocals = {
        user: null, // Unauthenticated
        supabase: buildSupabaseMock()
      }

      await expect(POST({ request: mockRequest, locals: mockLocals } as any)).rejects.toMatchObject({
        status: 401,
        message: 'Authentication required'
      })
    })
  })
})
