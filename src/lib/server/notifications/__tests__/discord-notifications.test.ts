import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('$env/static/private', () => ({
  DISCORD_BOT_TOKEN: 'test-bot-token'
}))

vi.mock('$env/static/public', () => ({
  PUBLIC_APP_URL: 'https://test.example.com'
}))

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

vi.mock('$lib/server/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

const mockCreateAdminClient = vi.fn()
const mockIsAdminRequest = vi.fn()

vi.mock('$lib/server/admin', () => ({
  createAdminClient: () => mockCreateAdminClient(),
  isAdminRequest: (...args: any[]) => mockIsAdminRequest(...args)
}))

import { sendDiscordDM, resetDiscordRateLimitState } from '../discord'
import { createNotificationService } from '../service'
import { POST as bulkTrackingPost } from '../../../../routes/api/admin/orders/bulk-tracking/+server'

describe('Discord DM rate-limit handling & bulk tracking notifications', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    resetDiscordRateLimitState()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  describe('sendDiscordDM rate limiting & channel caching', () => {
    it('retries createDMChannel on HTTP 429 using JSON retry_after and succeeds', async () => {
      const fetchMock = vi
        .fn()
        // 1st attempt at POST /users/@me/channels -> 429 rate limited
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'Retry-After': '0.01' }),
          text: async () => JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.01, global: false })
        })
        // 2nd attempt at POST /users/@me/channels -> 200 OK
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ 'X-RateLimit-Remaining': '4', 'X-RateLimit-Reset-After': '1.0' }),
          json: async () => ({ id: 'dm-channel-1', type: 1 })
        })
        // 1st attempt at POST /channels/dm-channel-1/messages -> 200 OK
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ 'X-RateLimit-Remaining': '4', 'X-RateLimit-Reset-After': '1.0' }),
          json: async () => ({ id: 'msg-101' })
        })

      globalThis.fetch = fetchMock as any

      const result = await sendDiscordDM('discord-user-1', 'Your tracking number is 123')

      expect(result).toEqual({ success: true, messageId: 'msg-101' })
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('retries sendMessage on HTTP 429 using Retry-After header and succeeds', async () => {
      const fetchMock = vi
        .fn()
        // createDMChannel -> 200 OK
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'dm-channel-2', type: 1 })
        })
        // sendMessage 1st attempt -> 429
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'Retry-After': '0.01' }),
          text: async () => 'Rate limited'
        })
        // sendMessage 2nd attempt -> 200 OK
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'msg-202' })
        })

      globalThis.fetch = fetchMock as any

      const result = await sendDiscordDM('discord-user-2', 'Tracking update')

      expect(result).toEqual({ success: true, messageId: 'msg-202' })
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('caches DM channel ID per Discord user to avoid redundant POST /users/@me/channels calls', async () => {
      const fetchMock = vi
        .fn()
        // createDMChannel (only called once for discord-user-3)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'dm-channel-cached', type: 1 })
        })
        // first sendMessage
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'msg-1' })
        })
        // second sendMessage (reuses cached channel)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'msg-2' })
        })

      globalThis.fetch = fetchMock as any

      const first = await sendDiscordDM('discord-user-3', 'First message')
      const second = await sendDiscordDM('discord-user-3', 'Second message')

      expect(first.success).toBe(true)
      expect(second.success).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/users/@me/channels')
      expect(fetchMock.mock.calls[1]?.[0]).toContain('/channels/dm-channel-cached/messages')
      expect(fetchMock.mock.calls[2]?.[0]).toContain('/channels/dm-channel-cached/messages')
    })
  })

  describe('NotificationService batch caching', () => {
    it('caches notification templates and skips group_buy_config lookup when group_buy_name is provided', async () => {
      const fetchMock = vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/users/@me/channels')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ id: 'dm-chan', type: 1 })
          }
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'msg-id' })
        }
      })
      globalThis.fetch = fetchMock as any

      let templateQueries = 0
      let groupBuyQueries = 0

      const supabaseMock = {
        from: vi.fn((table: string) => {
          if (table === 'users') {
            return {
              select: () => ({
                eq: () => ({
                  single: async () => ({
                    data: { id: 'u1', discord_id: 'disc-1', email: 'u1@example.com', name: 'User 1' },
                    error: null
                  })
                })
              })
            }
          }
          if (table === 'notification_preferences') {
            return {
              select: () => ({
                eq: () => ({
                  single: async () => ({ data: null, error: null })
                })
              })
            }
          }
          if (table === 'notification_templates') {
            templateQueries++
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    single: async () => ({
                      data: { body_template: 'Order #{{order_number}} ({{group_buy_name}}): {{tracking_number}}', is_active: true },
                      error: null
                    })
                  })
                })
              })
            }
          }
          if (table === 'group_buy_config') {
            groupBuyQueries++
            return {
              select: () => ({
                eq: () => ({
                  single: async () => ({ data: { name: 'April Group Buy' }, error: null })
                })
              })
            }
          }
          if (table === 'notifications') {
            return {
              insert: () => ({
                select: () => ({
                  single: async () => ({ data: { id: 'notif-1' }, error: null })
                })
              }),
              update: () => ({
                eq: async () => ({ error: null })
              })
            }
          }
          return {}
        })
      }

      const service = createNotificationService(supabaseMock as any)

      await service.send({
        userId: 'u1',
        orderId: 'o1',
        type: 'tracking_added',
        variables: {
          order_number: 'ORD-1',
          order_url: 'https://test.example.com/orders/o1',
          tracking_number: 'TRK1',
          group_buy_name: 'May 2026 Group Buy'
        }
      })

      await service.send({
        userId: 'u1',
        orderId: 'o2',
        type: 'tracking_added',
        variables: {
          order_number: 'ORD-2',
          order_url: 'https://test.example.com/orders/o2',
          tracking_number: 'TRK2',
          group_buy_name: 'May 2026 Group Buy'
        }
      })

      // Template is fetched only once across both sends
      expect(templateQueries).toBe(1)
      // group_buy_config is not queried at all when group_buy_name is passed in variables
      expect(groupBuyQueries).toBe(0)
    })
  })

  describe('POST /api/admin/orders/bulk-tracking sequential notification awaiting', () => {
    it('awaits all Discord notifications sequentially before returning response', async () => {
      mockIsAdminRequest.mockResolvedValue(true)

      const callOrder: string[] = []

      const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/users/@me/channels')) {
          const body = JSON.parse((init?.body as string) || '{}')
          callOrder.push(`open-dm:${body.recipient_id}`)
          await new Promise((r) => setTimeout(r, 15))
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ id: `chan-${body.recipient_id}`, type: 1 })
          }
        }
        callOrder.push(`send-msg:${url}`)
        await new Promise((r) => setTimeout(r, 15))
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: `msg-${Date.now()}` })
        }
      })
      globalThis.fetch = fetchMock as any

      const orders = [
        {
          id: 'order-1',
          order_number: 'ORD-001',
          status: 'paid',
          shipping_type: 'regular',
          tracking_number: null,
          user_id: 'user-1',
          group_buy_config: { name: 'June Group Buy' }
        },
        {
          id: 'order-2',
          order_number: 'ORD-002',
          status: 'paid',
          shipping_type: 'express',
          tracking_number: null,
          user_id: 'user-2',
          group_buy_config: { name: 'June Group Buy' }
        }
      ]

      mockCreateAdminClient.mockReturnValue({
        from: vi.fn((table: string) => {
          if (table === 'orders') {
            return {
              select: () => ({
                in: async () => ({ data: orders, error: null })
              }),
              update: () => ({
                eq: async () => ({ error: null })
              })
            }
          }
          if (table === 'order_status_history') {
            return {
              insert: async () => ({ error: null })
            }
          }
          if (table === 'users') {
            return {
              select: () => ({
                eq: (_col: string, userId: string) => ({
                  single: async () => ({
                    data: {
                      id: userId,
                      discord_id: `discord-${userId}`,
                      email: `${userId}@example.com`,
                      name: userId
                    },
                    error: null
                  })
                })
              })
            }
          }
          if (table === 'notification_preferences') {
            return {
              select: () => ({
                eq: () => ({
                  single: async () => ({ data: null, error: null })
                })
              })
            }
          }
          if (table === 'notification_templates') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    single: async () => ({
                      data: { body_template: 'Shipped {{order_number}}: {{tracking_number}}', is_active: true },
                      error: null
                    })
                  })
                })
              })
            }
          }
          if (table === 'notifications') {
            return {
              insert: () => ({
                select: () => ({
                  single: async () => ({ data: { id: 'notif-id' }, error: null })
                })
              }),
              update: () => ({
                eq: async () => ({ error: null })
              })
            }
          }
          return {}
        })
      })

      const request = {
        json: async () => ({
          entries: [
            { order_number: 'ORD-001', regular_tracking: '9400111899223397285268', express_tracking: null },
            { order_number: 'ORD-002', regular_tracking: null, express_tracking: '777333388880' }
          ]
        })
      }

      const response = (await bulkTrackingPost({
        request,
        locals: { user: { id: 'admin-1' } }
      } as any)) as any

      callOrder.push('handler-returned')

      expect(response.success).toBe(true)
      expect(response.updated).toBe(2)
      expect(response.notificationsSent).toBe(2)
      expect(response.notificationsFailed).toBe(0)

      // Verify notifications finished strictly sequentially BEFORE the handler returned
      expect(callOrder).toEqual([
        'open-dm:discord-user-1',
        'send-msg:https://discord.com/api/v10/channels/chan-discord-user-1/messages',
        'open-dm:discord-user-2',
        'send-msg:https://discord.com/api/v10/channels/chan-discord-user-2/messages',
        'handler-returned'
      ])
    })
  })
})
