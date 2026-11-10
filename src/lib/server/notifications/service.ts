/**
 * NotificationService - Main orchestrator for sending notifications
 * Handles user preferences, template rendering, and delivery
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  NotificationPayload,
  NotificationType,
  NotificationUser,
  NotificationPreferences,
  SendResult
} from './types'
import { sendDiscordDM, isDiscordConfigured } from './discord'
import { getTemplate, interpolateTemplate } from './templates'
import { logger } from '$lib/server/logger'

/**
 * Default notification preferences for users without explicit settings
 */
const DEFAULT_PREFERENCES: NotificationPreferences = {
  discord_order_status_change: true,
  discord_tracking_added: true,
  discord_order_shipped: true,
  discord_payment_reminder: true
}

/**
 * Maps notification types to preference field names
 */
const TYPE_TO_PREFERENCE: Record<NotificationType, keyof NotificationPreferences> = {
  order_status_change: 'discord_order_status_change',
  tracking_added: 'discord_tracking_added',
  payment_reminder: 'discord_payment_reminder'
}

export class NotificationService {
  private groupBuyNameById = new Map<string, string>()
  private activeGroupBuyName: string | null = null
  private templateCache = new Map<string, string>()

  constructor(private supabase: SupabaseClient) {}

  /**
   * Gets user's notification preferences
   */
  private async getUserPreferences(userId: string): Promise<NotificationPreferences> {
    const { data } = await this.supabase.from('notification_preferences').select('*').eq('user_id', userId).single()

    if (!data) {
      return DEFAULT_PREFERENCES
    }

    return {
      discord_order_status_change: data.discord_order_status_change ?? true,
      discord_tracking_added: data.discord_tracking_added ?? true,
      discord_order_shipped: data.discord_order_shipped ?? true,
      discord_payment_reminder: data.discord_payment_reminder ?? true
    }
  }

  /**
   * Gets user data needed for sending notifications
   */
  private async getUser(userId: string): Promise<NotificationUser | null> {
    const { data, error } = await this.supabase
      .from('users')
      .select('id, discord_id, email, name')
      .eq('id', userId)
      .single()

    if (error || !data) {
      logger.error({ userId, error }, 'Failed to fetch user for notification')
      return null
    }

    return data
  }

  /**
   * Records a notification in the database
   */
  private async recordNotification(
    payload: NotificationPayload,
    channel: 'discord' | 'email',
    status: 'pending' | 'sent' | 'failed',
    error?: string
  ): Promise<string | null> {
    const { data, error: insertError } = await this.supabase
      .from('notifications')
      .insert({
        user_id: payload.userId,
        order_id: payload.orderId,
        type: payload.type,
        channel,
        payload: payload.variables,
        status,
        sent_at: status === 'sent' ? new Date().toISOString() : null,
        error: error || null
      })
      .select('id')
      .single()

    if (insertError) {
      logger.error({ payload, error: insertError }, 'Failed to record notification')
      return null
    }

    return data?.id || null
  }

  /**
   * Check if user should receive this notification type via Discord
   */
  private async shouldSendDiscord(userId: string, type: NotificationType): Promise<boolean> {
    if (!isDiscordConfigured()) {
      return false
    }

    const preferences = await this.getUserPreferences(userId)
    const prefKey = TYPE_TO_PREFERENCE[type]
    return preferences[prefKey] ?? true
  }

  /**
   * Formats a raw group buy config name to include "Ron's" prefix
   */
  private formatGroupBuyName(name: string | null | undefined): string | null {
    if (!name) return null
    if (name.startsWith("Ron's")) return name
    return `Ron's ${name}`
  }

  /**
   * Gets the group buy name assigned to a specific order.
   * Falls back to the currently active group buy if the order has no assigned group buy.
   * Uses instance-level caching to avoid redundant DB queries during bulk notification sends.
   */
  private async getOrderGroupBuyName(orderId: string): Promise<string> {
    // First, try to get the group buy assigned to this order
    const { data: order } = await this.supabase.from('orders').select('group_buy_id').eq('id', orderId).single()

    if (order?.group_buy_id) {
      const cachedName = this.groupBuyNameById.get(order.group_buy_id)
      if (cachedName) {
        return cachedName
      }

      const { data: groupBuy } = await this.supabase
        .from('group_buy_config')
        .select('name')
        .eq('id', order.group_buy_id)
        .single()

      const formatted = this.formatGroupBuyName(groupBuy?.name)
      if (formatted) {
        this.groupBuyNameById.set(order.group_buy_id, formatted)
        return formatted
      }
    }

    if (this.activeGroupBuyName) {
      return this.activeGroupBuyName
    }

    // Fall back to the currently active group buy
    const { data: active, error } = await this.supabase
      .from('group_buy_config')
      .select('name')
      .eq('is_active', true)
      .single()

    if (error) {
      logger.error({ error }, 'Failed to fetch active group buy name, using fallback')
    }

    const formatted = this.formatGroupBuyName(active?.name)
    if (formatted) {
      this.activeGroupBuyName = formatted
      return formatted
    }

    // Last-resort fallback using current month/year
    const now = new Date()
    const month = now.toLocaleString('en-US', { month: 'long' })
    const year = now.getFullYear()
    const fallbackName = `Ron's ${month} ${year} Group Buy`
    logger.warn({ error, active }, `No group buy found for order ${orderId}, using fallback: ${fallbackName}`)
    return fallbackName
  }

  /**
   * Gets a cached template string for the current service instance
   */
  private async getCachedTemplate(type: NotificationType, channel: 'discord' | 'email'): Promise<string> {
    const cacheKey = `${type}:${channel}`
    const cached = this.templateCache.get(cacheKey)
    if (cached) {
      return cached
    }

    const template = await getTemplate(this.supabase, type, channel)
    this.templateCache.set(cacheKey, template)
    return template
  }

  /**
   * Sends a notification to a user
   * Checks preferences and delivers via appropriate channels
   */
  async send(payload: NotificationPayload): Promise<SendResult> {
    const { userId, type, variables } = payload

    logger.info({ userId, type, orderId: payload.orderId }, 'Processing notification')

    // Fetch user data and Discord preference concurrently
    const [user, shouldDiscord] = await Promise.all([
      this.getUser(userId),
      this.shouldSendDiscord(userId, type)
    ])

    if (!user) {
      return { success: false, error: 'User not found' }
    }

    if (!shouldDiscord) {
      logger.info({ userId, type }, 'Notification disabled by user preferences')
      return { success: true } // Not sending is still a "success" - user opted out
    }

    if (!user.discord_id) {
      logger.warn({ userId, type }, 'User has no Discord ID linked')
      return { success: false, error: 'User has no Discord account linked' }
    }

    // Use provided group_buy_name if available, otherwise resolve from order/active group buy
    const providedGroupBuyName = this.formatGroupBuyName(variables.group_buy_name)
    const groupBuyName = providedGroupBuyName || (await this.getOrderGroupBuyName(payload.orderId))
    const enrichedVariables = {
      ...variables,
      group_buy_name: groupBuyName
    }

    // Render the notification message (using instance-cached template)
    const template = await this.getCachedTemplate(type, 'discord')
    const message = interpolateTemplate(template, enrichedVariables)

    // Record notification as pending
    const notificationId = await this.recordNotification(payload, 'discord', 'pending')

    // Send via Discord
    const result = await sendDiscordDM(user.discord_id, message)

    // Update notification record
    if (notificationId) {
      if (result.success) {
        await this.supabase
          .from('notifications')
          .update({ status: 'sent', sent_at: new Date().toISOString() })
          .eq('id', notificationId)
      } else {
        await this.supabase
          .from('notifications')
          .update({ status: 'failed', error: result.error, attempts: 1 })
          .eq('id', notificationId)
      }
    }

    if (result.success) {
      logger.info({ userId, type, messageId: result.messageId }, 'Notification sent successfully')
    } else {
      logger.error({ userId, type, error: result.error }, 'Failed to send notification')
    }

    return result
  }

  /**
   * Sends a custom message (for admin manual trigger with custom text)
   */
  async sendCustom(userId: string, orderId: string, message: string): Promise<SendResult> {
    const user = await this.getUser(userId)
    if (!user?.discord_id) {
      return { success: false, error: 'User has no Discord account linked' }
    }

    // Record with type 'custom'
    await this.recordNotification(
      { userId, orderId, type: 'order_status_change', variables: { order_number: orderId, order_url: '' } },
      'discord',
      'pending'
    )

    return await sendDiscordDM(user.discord_id, message)
  }
}

/**
 * Create a notification service instance
 */
export function createNotificationService(supabase: SupabaseClient): NotificationService {
  return new NotificationService(supabase)
}
