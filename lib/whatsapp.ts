// WhatsApp notification service — server-only. One interface for every
// caller; the provider behind it (lib/whatsapp/providers) is chosen by
// WHATSAPP_PROVIDER = 'twilio' (default) | 'meta'. Switching back is the
// rollback.
//
// Meta's 24-hour rule (lib/whatsapp/window.ts): free text only reaches a
// number that wrote to us in the last 24 h. Outside it, the caller's
// template (opts.template) goes instead; without one the message is logged
// "skipped: no template" and the SMS backup takes over where it exists
// (lib/smsFallback.ts). Bot replies answer a message just received, so they
// always go as text.

import { logMessage, type SendOptions } from '@/lib/messageLog'
import { twilioSendText } from '@/lib/whatsapp/providers/twilio'
import { metaSendText, metaSendTemplate } from '@/lib/whatsapp/providers/meta'
import type { ProviderName, ProviderSendResult } from '@/lib/whatsapp/providers/types'
import type { TemplateSpec, LoggedTemplate } from '@/lib/whatsapp/templateTypes'
import { windowOpen } from '@/lib/whatsapp/window'
import { tpl, itemsLine } from '@/lib/whatsapp/templates'
import { blockedByTestGuard } from '@/lib/testGuard'
import { enqueueFailedSend } from '@/lib/messageRetry'
import { formatFCFA } from '@/lib/money'

// Re-exported so callers can type their options without a second import.
export type { SendOptions } from '@/lib/messageLog'

export function whatsappProvider(): ProviderName {
  return process.env.WHATSAPP_PROVIDER === 'meta' ? 'meta' : 'twilio'
}

// Error code / text logged when the window is closed and there is no
// template for this message.
export const NO_TEMPLATE_CODE = 'no_template'
export const NO_TEMPLATE_TEXT = 'skipped: no template'
// Meta: the template doesn't exist (yet) in that language.
export const TEMPLATE_MISSING = '132001'

// Twilio rejects WhatsApp bodies over 1600 chars (error 21617). We use a
// slightly tighter cap so the suffix added when continuing across parts
// still fits.
const MAX_WHATSAPP_LENGTH = 1500

// ── Language preference ──────────────────────────────────────────────────────
// Customers see notifications in one language at a time. 'fr' is the
// global default — the majority of users are in francophone West Africa.
// Lookup is intentionally lazy + cached-free; the column is small and on
// the customer row we usually already fetched for routing.
export type Lang = 'fr' | 'en'

export const DEFAULT_LANG: Lang = 'fr'

// Picks the right localised string. Pass both versions inline at the call
// site — keeps the translation visible next to the surrounding code and
// avoids a sprawl of id → string lookup tables.
export function pickLang(fr: string, en: string, lang: Lang | null | undefined): string {
  return lang === 'en' ? en : fr
}

// Convenience normaliser for things read out of the DB (column may be null
// for legacy rows that predate the column).
// Language for a number with no saved preference yet (a new user on the
// bot): guessed from what they wrote — English words → English, else French.
export function guessLang(text: string): Lang {
  return /\b(hi|hello|hey|help|register|start|english|good (morning|afternoon|evening)|cancel|reset|exit|skip|thanks?|please)\b/i.test(text)
    && !/[àâçéèêëîïôûùüÿœ]|\b(bonjour|salut|aide|merci|annuler|bonsoir)\b/i.test(text) ? 'en' : 'fr'
}

export function normalizeLang(value: string | null | undefined): Lang {
  return value === 'en' ? 'en' : 'fr'
}

// Lazy lookup of a customer's preferred_language by phone number — used by
// notifier helpers that only have the recipient phone (not the customer
// row) at hand. Falls back to DEFAULT_LANG when the row isn't found or the
// column is null. Imports supabaseAdmin locally to keep lib/whatsapp.ts's
// surface narrow when it's used from edge contexts.
export async function getLangByPhone(phone: string | null | undefined): Promise<Lang> {
  if (!phone) return DEFAULT_LANG
  // Normalise to the stored form: callers sometimes pass the raw Twilio
  // "whatsapp:+237…" From value, but customers.phone is stored as "+237…".
  // Without this the lookup misses and silently falls back to French.
  const normalised = phone.replace(/^whatsapp:/i, '').replace(/[^\d+]/g, '')
  if (!normalised) return DEFAULT_LANG
  const { supabaseAdmin } = await import('@/lib/supabaseAdmin')
  const { data } = await supabaseAdmin
    .from('customers')
    .select('preferred_language')
    .eq('phone', normalised)
    .maybeSingle()
  if (data) return normalizeLang(data.preferred_language)

  // Exact match missed — the same person can be stored as "+237670000000"
  // while the caller passes "237670000000" (guest checkout, organizer
  // whatsapp field, hand-typed numbers). Retry on the last 9 digits before
  // giving up, otherwise the customer silently gets the default language
  // instead of the one they picked.
  const tail = normalised.replace(/\D/g, '').slice(-9)
  if (tail.length >= 6) {
    const { data: loose } = await supabaseAdmin
      .from('customers')
      .select('preferred_language')
      .like('phone', `%${tail}`)
      .limit(1)
    if (loose && loose.length) return normalizeLang(loose[0].preferred_language)
  }
  return DEFAULT_LANG
}

// ── Core send ─────────────────────────────────────────────────────────────────

export interface SendResult {
  ok:     boolean
  status: number            // Twilio HTTP status (0 on network error)
  sid?:   string            // Twilio message SID when present
  twilioStatus?: string     // Twilio's own status field (queued, accepted, failed…)
  error?: string            // Short error string when ok=false
  errorCode?: string        // Twilio error code when Twilio returned one
  logId?: string | null     // message_log row written for this send
}

// Low-level single-shot send via Twilio. Does not split; callers that may
// hand in a body longer than 1600 chars should go through sendWhatsApp (or
// the explicit sendLongWhatsApp alias) which chunks first.
//
// Every outcome — accepted, rejected by Twilio, or a network throw — writes
// a message_log row. The row is inserted AFTER the send so a logging
// outage can't delay or block the message; awaited so serverless doesn't
// freeze the function before the insert lands.
type SendMode =
  | { kind: 'text' }
  | { kind: 'template'; spec: TemplateSpec; lang: Lang }

async function sendWhatsAppRaw(to: string, message: string, opts: SendOptions = {}, mode: SendMode = { kind: 'text' }): Promise<SendResult> {
  if (blockedByTestGuard(to)) return { ok: false, status: 0, error: 'blocked by TEST_ONLY_PHONE_PREFIX', errorCode: 'test_guard' }

  const provider = whatsappProvider()
  let r: ProviderSendResult
  let loggedTemplate: LoggedTemplate | null = null
  if (provider === 'meta') {
    if (mode.kind === 'template') {
      r = await metaSendTemplate(to, mode.spec, mode.lang)
      loggedTemplate = { ...mode.spec, lang: mode.lang, sent: true }
    } else {
      r = await metaSendText(to, message)
      // Kept so a 131047 (window closed after all) can resend it once.
      if (opts.template) loggedTemplate = { ...opts.template, sent: false }
    }
  } else {
    r = await twilioSendText(to, message)
  }
  const logBase = { channel: 'whatsapp' as const, from: r.from, to: r.to, body: message, ...opts, provider, loggedTemplate }

  // A refused notification is queued for a later retry when the cause is
  // temporary (trial daily cap 63038, rate limits, network, 5xx) — see
  // lib/messageRetry.ts. Retries themselves (opts.retryOf) are tracked by
  // the runner, not re-queued.
  const queueIfRetryable = async (logId: string | null, httpStatus: number, code: string | null, error: string) => {
    if (opts.retryOf) return
    if (opts.secrets?.length) return   // a code is never stored for a retry
    const queued = await enqueueFailedSend({
      to: r.to, body: message, context: opts.context, relatedId: opts.relatedId,
      customerId: opts.customerId, logId, errorCode: code, error, httpStatus,
      template: provider === 'meta' ? (opts.template ?? null) : null,
    })
    console.error(`[whatsapp] send FAILED context=${opts.context ?? '-'} related=${opts.relatedId ?? '-'} to=${r.to} code=${code ?? httpStatus} → ${queued ? 'QUEUED for retry' : 'not retried'}`)
  }

  if (!r.ok) {
    if (r.httpStatus === 0) console.error(`[whatsapp] send THREW to=${r.to}: ${r.errorDetail}`)
    else console.error(`[whatsapp] send FAILED to=${r.to} status=${r.httpStatus} body=${r.rawError ?? ''}`)
    const logId = await logMessage({ ...logBase, status: 'failed', errorCode: r.errorCode ?? null, errorMessage: r.errorDetail ?? null })
    await queueIfRetryable(logId, r.httpStatus, r.errorCode ?? null, r.errorDetail ?? '')
    // Meta refuses some sends at once (e.g. 131030, a number not allowed on
    // the test number): same SMS backup as when the webhook reports it.
    if (provider === 'meta' && logId && r.errorCode && opts.context !== 'verification_code') {
      const { smsFallbackForLog } = await import('@/lib/smsFallback')
      await smsFallbackForLog(logId, r.errorCode)
    }
    return { ok: false, status: r.httpStatus, error: r.rawError, errorCode: r.errorCode ?? undefined, logId }
  }
  console.log(`[whatsapp] send ok (${provider}${mode.kind === 'template' ? ` template ${mode.spec.name}` : ''}) to=${r.to} id=${r.id ?? '-'} providerStatus=${r.providerStatus ?? '-'}`)
  const logId = await logMessage({ ...logBase, status: 'queued', twilioSid: r.id ?? null })
  return { ok: true, status: r.httpStatus, sid: r.id, twilioStatus: r.providerStatus, logId }
}

// Meta, window closed: the template, or "skipped: no template" + the SMS
// backup (logged as a failed WhatsApp row so the admin log shows it).
async function sendOutsideWindow(to: string, message: string, opts: SendOptions): Promise<SendResult> {
  if (blockedByTestGuard(to)) return { ok: false, status: 0, error: 'blocked by TEST_ONLY_PHONE_PREFIX', errorCode: 'test_guard' }
  if (opts.template) {
    const lang = opts.template.lang ?? await getLangByPhone(to)
    const r = await sendWhatsAppRaw(to, message, opts, { kind: 'template', spec: opts.template, lang })
    // 132001: no approved template in that language (e.g. EN still under
    // review / rejected) → the French one.
    if (!r.ok && r.errorCode === TEMPLATE_MISSING && lang === 'en') {
      return sendWhatsAppRaw(to, message, opts, { kind: 'template', spec: opts.template, lang: 'fr' })
    }
    return r
  }
  const dest = `+${to.replace(/^whatsapp:/i, '').replace(/\D/g, '')}`
  console.warn(`[whatsapp] ${NO_TEMPLATE_TEXT} context=${opts.context ?? '-'} to=${dest} (outside the 24 h window)`)
  const logId = await logMessage({
    channel: 'whatsapp', from: process.env.NEXT_PUBLIC_WHATSAPP_BOT_NUMBER ?? '', to: dest, body: message, ...opts,
    provider: 'meta', status: 'failed', errorCode: NO_TEMPLATE_CODE, errorMessage: NO_TEMPLATE_TEXT,
  })
  // Login codes: the code routes send their own SMS on any WhatsApp failure.
  if (logId && opts.context !== 'verification_code') {
    const { smsFallbackForLog } = await import('@/lib/smsFallback')
    await smsFallbackForLog(logId, NO_TEMPLATE_CODE)
  }
  return { ok: false, status: 0, error: NO_TEMPLATE_TEXT, errorCode: NO_TEMPLATE_CODE, logId }
}

// A free-text send Meta refused with 131047 (the window had closed after
// all): its template, once. Returns true when the template went out.
export async function resendWithTemplate(logId: string): Promise<boolean> {
  const { supabaseAdmin } = await import('@/lib/supabaseAdmin')
  const { data: row } = await supabaseAdmin.from('message_log').select('*').eq('id', logId).maybeSingle()
  const t = row?.template as (LoggedTemplate & { redacted?: boolean }) | null | undefined
  // A login code's marker has no parameters: nothing to resend.
  if (!row || !t || t.sent || t.resent || t.redacted || !Array.isArray(t.params)) return false
  await supabaseAdmin.from('message_log').update({ template: { ...t, resent: true } }).eq('id', logId)
  const lang = t.lang ?? await getLangByPhone(row.to_number as string)
  const r = await sendWhatsAppRaw(row.to_number as string, (row.body as string) ?? '', {
    context: (row.context as string) ?? undefined, relatedId: row.related_id as string | null,
    customerId: row.customer_id as string | null, retryOf: 'template_resend',
  }, { kind: 'template', spec: { name: t.name, params: t.params, button: t.button }, lang })
  return r.ok
}

// Splits a long WhatsApp body into chunks ≤ MAX_WHATSAPP_LENGTH. Prefers
// breaks at double-newline (section boundaries), then single newline, then
// the last space, and finally a hard cut. Exported for tests; production
// callers should use sendWhatsApp / sendLongWhatsApp.
export function splitWhatsAppMessage(message: string, max = MAX_WHATSAPP_LENGTH): string[] {
  if (message.length <= max) return [message]
  const parts: string[] = []
  let remaining = message
  while (remaining.length > max) {
    const slice = remaining.slice(0, max)
    const minSplit = Math.floor(max * 0.5)
    let splitAt = slice.lastIndexOf('\n\n')
    if (splitAt < minSplit) {
      const nl = slice.lastIndexOf('\n')
      if (nl >= minSplit) splitAt = nl
    }
    if (splitAt < minSplit) {
      const sp = slice.lastIndexOf(' ')
      if (sp >= minSplit) splitAt = sp
    }
    if (splitAt < minSplit) splitAt = max
    parts.push(remaining.slice(0, splitAt).trimEnd())
    remaining = remaining.slice(splitAt).replace(/^\s+/, '')
  }
  if (remaining.length > 0) parts.push(remaining)
  return parts
}

// Sends a WhatsApp message via Twilio. Always resolves with a SendResult;
// never throws. Keep callers resilient to individual recipient failures.
//
// Long bodies are split at natural breakpoints so we never hit Twilio's
// 1600-char limit (error 21617). The returned SendResult reflects the last
// chunk — if any earlier chunk failed, we still attempt the rest so the
// recipient at least gets partial output.
//
// An accepted send can still fail later: the provider reports it in its
// delivery callback (Twilio status callback / Meta webhook "statuses"),
// which updates message_log and triggers the retry queue / SMS backup
// (lib/messageStatus.ts). At this layer we only see immediate refusals
// (bad number, rate limits, network failures).
//
// `opts` carries the message-log context — what triggered this send, and
// which order/event/customer it belongs to. A split body produces one
// message_log row per chunk (they're separate Twilio messages with separate
// delivery receipts), all sharing the same context.
export async function sendWhatsApp(to: string, message: string, opts: SendOptions = {}): Promise<SendResult> {
  // Meta: outside the 24-hour window only a template goes through. A bot
  // reply answers a message we just got, so its window is open.
  if (whatsappProvider() === 'meta' && opts.context !== 'bot_reply' && !(await windowOpen(to))) {
    return sendOutsideWindow(to, message, opts)
  }
  if (message.length <= MAX_WHATSAPP_LENGTH) {
    return sendWhatsAppRaw(to, message, opts)
  }
  const parts = splitWhatsAppMessage(message)
  let last: SendResult = { ok: true, status: 0 }
  for (const part of parts) {
    last = await sendWhatsAppRaw(to, part, opts)
  }
  return last
}

// Explicit alias for callers that want to signal "this body might be long."
// Behaviour is identical to sendWhatsApp — both auto-split — but the name
// documents intent at the call site.
export async function sendLongWhatsApp(to: string, message: string, opts: SendOptions = {}): Promise<SendResult> {
  return sendWhatsApp(to, message, opts)
}

// ── Notification templates ────────────────────────────────────────────────────

interface OrderItem { name: string; quantity: number; price: number }

interface OrderPayload {
  id: string
  customer_name: string
  customer_phone: string
  items: OrderItem[]
  total_price: number
  created_at: string
  // 'delivery' changes the "ready" and "delivered" wording (V1).
  fulfilment?: string | null
}

function last4(orderId: string): string {
  return orderId.replace(/-/g, '').slice(-4).toUpperCase()
}

// Sent to a customer right after their web order is inserted, before the
// vendor has accepted/prepared anything. "Placed" distinguishes it from
// notifyCustomerOrderConfirmed, which fires when the vendor sends "ok XXXX".
//
// `prepLine` is a pre-formatted single-language estimate (callers localise
// it via prepTimeLine in lib/whatsapp/ordering.ts). Empty string when the
// restaurant hasn't set a range.
export async function notifyCustomerOrderPlaced(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  trackingUrl: string,
  prepLine = '',
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const items = Array.isArray(order.items) ? order.items : []
  const itemsLabel = pickLang('Articles', 'Items', lang)
  const itemBullet = lang === 'en' ? '  • ' : '  • '
  const itemLines = items.map(i => `${itemBullet}${i.quantity}× ${i.name} — ${formatFCFA(Number(i.price))}`).join('\n')

  const msg = [
    pickLang(`📥 *Commande reçue!*`, `📥 *Order received!*`, lang),
    ``,
    pickLang(`🧾 Commande #${id4}`, `🧾 Order #${id4}`, lang),
    `🏪 ${restaurantName}`,
    ``,
    `🍽️ *${itemsLabel}:*`,
    itemLines,
    ``,
    `💰 *Total: ${formatFCFA(Number(order.total_price))}*`,
    ...(prepLine ? [``, prepLine] : []),
    ``,
    pickLang(
      `Le restaurant a été notifié. Vous recevrez un message dès qu'il confirme votre commande.`,
      `The restaurant has been notified. You'll get a message as soon as it confirms your order.`,
      lang,
    ),
    ``,
    // Q1: trackingUrl is the order's QR link (shown at pickup / delivery).
    pickLang(`🧾 Votre commande (QR à montrer) :`, `🧾 Your order (QR to show):`, lang),
    trackingUrl,
    pickLang(`Code de secours : #${id4}`, `Backup code: #${id4}`, lang),
  ].join('\n')

  await sendWhatsApp(customerPhone, msg, {
    context: 'order_notification', relatedId: order.id, ...opts,
    template: { ...tpl.commandeRecue(id4, restaurantName, itemsLine(items), formatFCFA(Number(order.total_price)), trackingUrl), lang },
  })
}

export async function notifyCustomerOrderConfirmed(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const msg = pickLang(
    `✅ Votre commande #${id4} a été confirmée! En attente de préparation. — ${restaurantName}`,
    `✅ Your order #${id4} has been confirmed! Waiting to be prepared. — ${restaurantName}`,
    lang,
  )
  await sendWhatsApp(customerPhone, msg, {
    context: 'order_status_update', relatedId: order.id, ...opts,
    template: { ...tpl.commandeConfirmee(id4, restaurantName), lang },
  })
}

export async function notifyCustomerOrderPreparing(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const msg = pickLang(
    `🍳 Votre commande #${id4} est en cours de préparation! — ${restaurantName}`,
    `🍳 Your order #${id4} is being prepared! — ${restaurantName}`,
    lang,
  )
  await sendWhatsApp(customerPhone, msg, {
    context: 'order_status_update', relatedId: order.id, ...opts,
  })
}

export async function notifyCustomerOrderReady(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const msg = order.fulfilment === 'delivery'
    ? pickLang(
        `🛵 Votre commande #${id4} est prête, le livreur de ${restaurantName} arrive.`,
        `🛵 Your order #${id4} is ready, ${restaurantName}'s rider is on the way.`,
        lang,
      )
    : pickLang(
        `🎉 Votre commande #${id4} est prête! Venez la récupérer chez ${restaurantName}.`,
        `🎉 Your order #${id4} is ready! Come pick it up at ${restaurantName}.`,
        lang,
      )
  await sendWhatsApp(customerPhone, msg, {
    context: 'order_status_update', relatedId: order.id, ...opts,
    template: {
      ...(order.fulfilment === 'delivery' ? tpl.commandePreteLivraison(id4, restaurantName) : tpl.commandePreteRetrait(id4, restaurantName)),
      lang,
    },
  })
}

// Q2: a delivery order leaves the restaurant ("En livraison"). The customer
// gets the code to give the rider, and how to confirm it arrived.
export async function notifyCustomerOutForDelivery(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  // Q5: the customer's secret delivery code — not the order number, which
  // the restaurant and the rider know.
  const { deliveryCode } = await import('@/lib/scanTokens')
  const code = deliveryCode(order.id)
  await sendWhatsApp(customerPhone, pickLang(
    `🛵 Votre commande #${id4} est en route — ${restaurantName}.\n\nCode de livraison : *${code}* — donnez-le au livreur seulement à la réception.\nOu répondez *reçu* quand elle arrive.`,
    `🛵 Your order #${id4} is on its way — ${restaurantName}.\n\nDelivery code: *${code}* — give it to the rider only when you receive it.\nOr reply *received* when it arrives.`,
    lang,
  ), { context: 'order_status_update', relatedId: order.id, ...opts, secrets: [code], template: { ...tpl.commandeEnRoute(id4, restaurantName), lang } })
}

export async function notifyCustomerOrderDelivered(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const msg = order.fulfilment === 'delivery'
    ? pickLang(
        `✅ Commande #${id4} livrée. Merci et bon appétit! — ${restaurantName}`,
        `✅ Order #${id4} delivered. Thank you and enjoy! — ${restaurantName}`,
        lang,
      )
    : pickLang(
        `✅ Commande #${id4} récupérée. Merci et bon appétit! — ${restaurantName}`,
        `✅ Order #${id4} picked up. Thank you and enjoy! — ${restaurantName}`,
        lang,
      )
  await sendWhatsApp(customerPhone, msg, {
    context: 'order_status_update', relatedId: order.id, ...opts,
  })
}

export async function notifyCustomerOrderCancelled(
  customerPhone: string,
  order: OrderPayload,
  restaurantName: string,
  lang: Lang = DEFAULT_LANG,
  opts: SendOptions = {},
): Promise<void> {
  const id4 = last4(order.id)
  const msg = pickLang(
    `❌ Votre commande #${id4} a été annulée par *${restaurantName}*.\n\nEnvoyez "commander" pour passer une nouvelle commande.`,
    `❌ Your order #${id4} has been cancelled by *${restaurantName}*.\n\nSend "commander" to place a new order.`,
    lang,
  )
  await sendWhatsApp(customerPhone, msg, {
    context: 'order_status_update', relatedId: order.id, ...opts,
    template: { ...tpl.commandeAnnulee(id4, restaurantName), lang },
  })
}
