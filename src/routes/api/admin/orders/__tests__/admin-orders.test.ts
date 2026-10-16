import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ORDER_STATUS_CONFIG, getNextStatuses } from '$lib/admin-shared'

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

// Mock env
vi.mock('$env/static/public', () => ({
  PUBLIC_APP_URL: 'https://test.example.com'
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

// Mock notification service
const mockSendNotification = vi.fn().mockResolvedValue({ success: true })
vi.mock('$lib/server/notifications', () => ({
  createNotificationService: vi.fn(() => ({
    send: mockSendNotification
  }))
}))

// Mock admin module
vi.mock('$lib/server/admin', () => {
  const createAdminClientMock = vi.fn()
  const isAdminMock = vi.fn()

  const requireAdminWithClientMock = vi.fn(async (locals: any) => {
    if (!locals.user) {
      const err = new Error('Not authenticated')
      ;(err as any).status = 401
      throw err
    }

    const adminClient = createAdminClientMock()
    const { data: userData } = await adminClient.from('users').select('discord_id').eq('id', locals.user.id).single()

    const authorized = await isAdminMock(userData?.discord_id, adminClient)
    if (!authorized) {
      const err = new Error('Not authorized')
      ;(err as any).status = 403
      throw err
    }

    return { user: locals.user, adminClient }
  })

  return {
    createAdminClient: createAdminClientMock,
    isAdmin: isAdminMock,
    requireAdminWithClient: requireAdminWithClientMock,
    ORDER_STATUS_CONFIG,
    getNextStatuses
  }
})

import { createAdminClient, isAdmin, requireAdminWithClient } from '$lib/server/admin'
import { POST } from '../[id]/status/+server'

/**
 * Creates a mock Supabase admin client for status update testing.
 */
function buildAdminClientMock(options: {
  discordId?: string | null
  order?: any
  orderError?: any
  updateError?: any
  historyError?: any
} = {}) {
  const updateMock = vi.fn().mockReturnValue({
    eq: vi.fn().mockResolvedValue({ error: options.updateError ?? null })
  })

  const insertHistoryMock = vi.fn().mockResolvedValue({
    error: options.historyError ?? null
  })

  const defaultOrder = {
    id: 'order-123',
    order_number: 'ORD-TEST-123',
    status: 'pending',
    user_id: 'buyer-user-id',
    paid_at: null,
    shipped_at: null,
    user: {
      paypal_email: 'buyer@example.com',
      email: 'buyer@example.com'
    }
  }

  const fromMock = vi.fn((table: string) => {
    if (table === 'users') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: {
                discord_id: options.discordId !== undefined ? options.discordId : 'admin-discord-id'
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
            single: vi.fn().mockResolvedValue(
              options.orderError
                ? { data: null, error: options.orderError }
                : options.order === null
                  ? { data: null, error: null }
                  : { data: options.order ?? defaultOrder, error: null }
            )
          })
        }),
        update: updateMock
      }
    }

    if (table === 'order_status_history') {
      return {
        insert: insertHistoryMock
      }
    }

    return {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
      insert: vi.fn().mockResolvedValue({ error: null })
    }
  })

  return {
    from: fromMock,
    _updateMock: updateMock,
    _insertHistoryMock: insertHistoryMock
  }
}

describe('POST /api/admin/orders/[id]/status (Admin & Security)', () => {
  const mockAdminLocals = {
    user: { id: 'admin-user-id' }
  }

  let adminClient: ReturnType<typeof buildAdminClientMock>

  beforeEach(() => {
    vi.clearAllMocks()
    adminClient = buildAdminClientMock()
    vi.mocked(createAdminClient).mockReturnValue(adminClient as any)
    vi.mocked(isAdmin).mockResolvedValue(true)
  })

  describe('Authentication & Authorization', () => {
    it('throws 401 when request is unauthenticated (no locals.user)', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced' })
      }

      await expect(
        POST({
          params: { id: 'order-123' },
          request: mockRequest,
          locals: { user: null } as any
        } as any)
      ).rejects.toMatchObject({
        status: 401,
        message: 'Not authenticated'
      })
    })

    it('throws 403 when user is not an authorized admin', async () => {
      const nonAdminClient = buildAdminClientMock({ discordId: 'regular-discord-id' })
      vi.mocked(createAdminClient).mockReturnValue(nonAdminClient as any)
      vi.mocked(isAdmin).mockResolvedValue(false)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced' })
      }

      await expect(
        POST({
          params: { id: 'order-123' },
          request: mockRequest,
          locals: { user: { id: 'non-admin-user' } } as any
        } as any)
      ).rejects.toMatchObject({
        status: 403,
        message: 'Not authorized'
      })

      expect(isAdmin).toHaveBeenCalledWith('regular-discord-id', expect.anything())
    })

    it('proceeds successfully when user is verified as admin', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced' })
      }

      const result = (await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)) as any

      expect(result.success).toBe(true)
    })
  })

  describe('Payload & Schema Validation', () => {
    it('returns 400 when status is missing from request body', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({ notes: 'Note without status' })
      }

      const result = (await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)) as any

      expect(result.status).toBe(400)
      expect(result.error).toBe('Invalid request body')
    })

    it('throws 400 when status is an unknown value not in ORDER_STATUS_CONFIG', async () => {
      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'fabricated_status' })
      }

      await expect(
        POST({
          params: { id: 'order-123' },
          request: mockRequest,
          locals: mockAdminLocals as any
        } as any)
      ).rejects.toMatchObject({
        status: 400,
        message: 'Invalid status'
      })
    })

    it('throws 404 when target order does not exist', async () => {
      const notFoundClient = buildAdminClientMock({ order: null })
      vi.mocked(createAdminClient).mockReturnValue(notFoundClient as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced' })
      }

      await expect(
        POST({
          params: { id: 'non-existent-order' },
          request: mockRequest,
          locals: mockAdminLocals as any
        } as any)
      ).rejects.toMatchObject({
        status: 404,
        message: 'Order not found'
      })
    })
  })

  describe('Finding 11: Status Transition Validation', () => {
    it('allows valid forward transition: pending -> invoiced', async () => {
      const client = buildAdminClientMock({
        order: {
          id: 'order-123',
          order_number: 'ORD-TEST-123',
          status: 'pending',
          user_id: 'buyer-user-id',
          paid_at: null,
          shipped_at: null,
          user: { paypal_email: 'buyer@example.com' }
        }
      })
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced', notes: 'Invoice sent' })
      }

      const result = (await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)) as any

      expect(result.success).toBe(true)
      expect(result.oldStatus).toBe('pending')
      expect(result.newStatus).toBe('invoiced')
    })

    it('allows valid forward transition: invoiced -> paid and sets paid_at timestamp', async () => {
      const client = buildAdminClientMock({
        order: {
          id: 'order-123',
          order_number: 'ORD-TEST-123',
          status: 'invoiced',
          user_id: 'buyer-user-id',
          paid_at: null,
          shipped_at: null,
          user: { paypal_email: 'buyer@example.com' }
        }
      })
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'paid' })
      }

      const result = (await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)) as any

      expect(result.success).toBe(true)
      expect(result.oldStatus).toBe('invoiced')
      expect(result.newStatus).toBe('paid')
      expect(client._updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'paid',
          paid_at: expect.any(String)
        })
      )
    })

    it('allows valid forward transition: paid -> shipped and sets shipped_at timestamp', async () => {
      const client = buildAdminClientMock({
        order: {
          id: 'order-123',
          order_number: 'ORD-TEST-123',
          status: 'paid',
          user_id: 'buyer-user-id',
          paid_at: '2026-10-01T00:00:00Z',
          shipped_at: null,
          user: { paypal_email: 'buyer@example.com' }
        }
      })
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'shipped' })
      }

      const result = (await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)) as any

      expect(result.success).toBe(true)
      expect(result.oldStatus).toBe('paid')
      expect(result.newStatus).toBe('shipped')
      expect(client._updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'shipped',
          shipped_at: expect.any(String)
        })
      )
    })

    it('rejects invalid status transition: delivered back to pending', async () => {
      const client = buildAdminClientMock({
        order: {
          id: 'order-123',
          order_number: 'ORD-TEST-123',
          status: 'delivered',
          user_id: 'buyer-user-id',
          paid_at: '2026-10-01T00:00:00Z',
          shipped_at: '2026-10-05T00:00:00Z',
          user: { paypal_email: 'buyer@example.com' }
        }
      })
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'pending' })
      }

      // Delivered is a terminal state (getNextStatuses('delivered') === [])
      // When Finding 11 is applied, invalid transitions must throw a 400 error
      await expect(
        POST({
          params: { id: 'order-123' },
          request: mockRequest,
          locals: mockAdminLocals as any
        } as any)
      ).rejects.toMatchObject({
        status: 400
      })
    })

    it('rejects invalid status transition: pending directly to delivered', async () => {
      const client = buildAdminClientMock({
        order: {
          id: 'order-123',
          order_number: 'ORD-TEST-123',
          status: 'pending',
          user_id: 'buyer-user-id',
          paid_at: null,
          shipped_at: null,
          user: { paypal_email: 'buyer@example.com' }
        }
      })
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'delivered' })
      }

      // Direct transition from pending to delivered skips invoicing, payment, and shipping
      await expect(
        POST({
          params: { id: 'order-123' },
          request: mockRequest,
          locals: mockAdminLocals as any
        } as any)
      ).rejects.toMatchObject({
        status: 400
      })
    })
  })

  describe('History and Notifications', () => {
    it('records state change in order_status_history', async () => {
      const client = buildAdminClientMock()
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced', notes: 'Sent PayPal invoice' })
      }

      await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)

      expect(client._insertHistoryMock).toHaveBeenCalledWith({
        order_id: 'order-123',
        old_status: 'pending',
        new_status: 'invoiced',
        changed_by: 'admin-user-id',
        notes: 'Sent PayPal invoice'
      })
    })

    it('fires status change notification with template variables', async () => {
      const client = buildAdminClientMock()
      vi.mocked(createAdminClient).mockReturnValue(client as any)

      const mockRequest = {
        json: vi.fn().mockResolvedValue({ status: 'invoiced' })
      }

      await POST({
        params: { id: 'order-123' },
        request: mockRequest,
        locals: mockAdminLocals as any
      } as any)

      expect(mockSendNotification).toHaveBeenCalledWith({
        userId: 'buyer-user-id',
        orderId: 'order-123',
        type: 'order_status_change',
        variables: expect.objectContaining({
          order_number: 'ORD-TEST-123',
          status: 'Invoiced',
          previous_status: 'Pending',
          paypal_email: 'buyer@example.com'
        })
      })
    })
  })
})
