// Delivery status of a message we sent — server-only, provider-neutral.
//
// The provider reports each message's progress (Twilio status callback,
// Meta webhook "statuses"):
//   queued → sent → delivered → read      ('read' is WhatsApp-only)
//   queued → sent → undelivered           (reachable number, message dropped)
//   queued → failed                       (rejected outright)
// We match the message_log row by the provider message id (twilio_sid
// column: Twilio SID or Meta wamid) and update it in place. A first move
// into failed/undelivered queues a retry (lib/messageRetry.ts) and the SMS
// backup (lib/smsFallback.ts).
//
// Never throws: a provider must not retry because our DB hiccuped.

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { normalizeLogNumber, type MessageStatus } from '@/lib/messageLog'
import { requeueFromStatusCallback } from '@/lib/messageRetry'
import { smsFallbackForLog } from '@/lib/smsFallback'

export const META_WINDOW_CLOSED = '131047'

// Delivery is monotonic: callbacks can arrive out of order, and a late
// 'sent' arriving after 'delivered' must not walk the row backwards.
// Terminal states (failed/undelivered) always win — they carry the error.
const RANK: Record<MessageStatus, number> = {
  queued: 0, sent: 1, delivered: 2, read: 3, failed: 4, undelivered: 4,
}

export interface DeliveryUpdate {
  providerId: string
  status: MessageStatus
  errorCode?: string | null
  errorMessage?: string | null
  cost?: number | null
  // For a stub row when we have no row for this id.
  to?: string
  from?: string
  channel?: 'whatsapp' | 'sms'
  tag?: string            // log prefix
}

export async function applyDeliveryStatus(u: DeliveryUpdate): Promise<void> {
  const tag = u.tag ?? '[delivery-status]'
  const sid = u.providerId
  const status = u.status
  try {
    const { data: existing } = await supabaseAdmin
      .from('message_log')
      .select('id, status')
      .eq('twilio_sid', sid)
      .maybeSingle()

    const errorCode = u.errorCode || null
    const patch: Record<string, unknown> = {
      status,
      status_updated_at: new Date().toISOString(),
    }
    if (errorCode) {
      patch.error_code = errorCode
      patch.error_message = u.errorMessage || `Error ${errorCode}`
    }
    if (u.cost !== null && u.cost !== undefined && Number.isFinite(u.cost)) patch.cost = Math.abs(u.cost)

    if (!existing) {
      // No row: the send predates the log, or the insert failed. Create a
      // stub so the delivery receipt (and its cost) isn't lost.
      await supabaseAdmin.from('message_log').insert({
        twilio_sid:  sid,
        direction:   'outbound',
        channel:     u.channel ?? 'whatsapp',
        from_number: normalizeLogNumber(u.from ?? ''),
        to_number:   normalizeLogNumber(u.to ?? ''),
        ...patch,
      })
      console.log(`${tag} ${sid} → ${status} (stub row created)`)
      return
    }

    const current = existing.status as MessageStatus
    if ((RANK[status] ?? 0) < (RANK[current] ?? 0)) {
      // Out-of-order callback — keep the further-along status but still take
      // the cost, which may only arrive on the later callback.
      if (patch.cost !== undefined) {
        await supabaseAdmin.from('message_log').update({ cost: patch.cost }).eq('id', existing.id)
      }
      console.log(`${tag} ${sid} late "${status}" behind "${current}" — status kept`)
      return
    }

    const { error } = await supabaseAdmin
      .from('message_log')
      .update(patch)
      .eq('id', existing.id)
    if (error) {
      console.error(`${tag} update failed for ${sid}:`, error.message)
    } else {
      console.log(`${tag} ${sid} → ${status}${errorCode ? ` (error ${errorCode})` : ''}`)
    }

    // Accepted, then refused for a temporary reason (daily cap, rate
    // limits): queue the notification for a later retry. Only on the first
    // transition into a terminal state, so a duplicate callback doesn't
    // count as another failed attempt.
    if ((status === 'failed' || status === 'undelivered') && current !== status && !error) {
      // Meta 131047: free text after the 24-hour window closed — send the
      // message's template once; the SMS backup only when that isn't possible.
      if (errorCode === META_WINDOW_CLOSED) {
        const { resendWithTemplate } = await import('@/lib/whatsapp')
        if (await resendWithTemplate(existing.id as string)) return
      }
      await requeueFromStatusCallback(existing.id as string, errorCode)
      // Outside the 24 h window / not reachable: one SMS instead, for login
      // codes and the key confirmations only (lib/smsFallback.ts).
      await smsFallbackForLog(existing.id as string, errorCode)
    }
  } catch (e) {
    console.error(`${tag} handler threw:`, (e as Error).message)
  }
}
