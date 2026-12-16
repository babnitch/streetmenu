// Event-subscription + broadcast helpers (server-only).
//
// Two domains in one file because they share the same audience query
// (`active subscribers in city X matching category Y`).

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { sendWhatsApp, normalizeLang, pickLang, type Lang, type SendOptions } from '@/lib/whatsapp'
import { categoryLabelBilingual } from '@/lib/categoryLabels'
import { formatEventWhen } from '@/lib/eventDate'
import { formatFCFA } from '@/lib/money'
import { SITE_URL } from '@/lib/siteUrl'
import { tpl } from '@/lib/whatsapp/templates'
import type { TemplateSpec } from '@/lib/whatsapp/templateTypes'

// ── Constants ───────────────────────────────────────────────────────────────

// Offered cities / categories (reference data).
export { isOfferedCity as isSubscriptionCity } from '@/lib/cities'
// The canonical list lives in lib/categoryLabels.ts (client-safe).
export { eventCategories } from '@/lib/categoryLabels'

// Twilio's published WhatsApp rate is ~1 msg/sec on shared-sender, much
// higher on dedicated. Batching 100/min keeps us well inside both.
const MAX_PER_EVENT_NOTIFICATION = 100
const BATCH_SIZE = 20            // sent per Promise.allSettled wave
const BATCH_DELAY_MS = 1000      // sleep between waves → 20/sec ≈ 1200/min

const BASE_URL = SITE_URL

// ── Types ───────────────────────────────────────────────────────────────────

export interface SubscriberRow {
  id:          string
  customer_id: string
  city:        string
  categories:  string[] | null
  customers:   { phone: string; name: string; preferred_language?: string | null } | null
}

interface MatchOpts {
  city: string
  category?: string | null
  limit?: number
}

// ── Audience queries ────────────────────────────────────────────────────────

// Returns the active subscribers whose city matches and either have no
// category filter or include the supplied category in their whitelist.
// Returned with the joined customer row so callers can fire WhatsApp without
// a second roundtrip.
export async function findMatchingSubscribers(opts: MatchOpts): Promise<SubscriberRow[]> {
  const { city, category, limit } = opts
  // Pull every active subscriber for the city; category filter is applied in
  // JS because Postgres `array_position(categories, $1) IS NOT NULL OR
  // categories IS NULL` is awkward through PostgREST.
  const q = supabaseAdmin
    .from('event_subscriptions')
    .select('id, customer_id, city, categories, customers(phone, name, preferred_language)')
    .eq('city', city)
    .eq('is_active', true)

  const { data, error } = limit ? await q.limit(limit) : await q
  if (error) {
    console.error('[subscriptions] findMatchingSubscribers failed:', error.message)
    return []
  }
  const rows = (data ?? []) as unknown as SubscriberRow[]
  if (!category) return rows
  return rows.filter(r => !r.categories || r.categories.length === 0 || r.categories.includes(category))
}

export async function countMatchingSubscribers(opts: MatchOpts): Promise<number> {
  return (await findMatchingSubscribers(opts)).length
}

// ── Pricing ─────────────────────────────────────────────────────────────────

export interface BroadcastPricing {
  price_per_recipient: number
  min_charge:          number
  max_message_length:  number
}

export async function getActivePricing(): Promise<BroadcastPricing> {
  const { data } = await supabaseAdmin
    .from('broadcast_pricing')
    .select('price_per_recipient, min_charge, max_message_length')
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data ?? { price_per_recipient: 50, min_charge: 1000, max_message_length: 1000 }
}

export function computeBroadcastCost(recipients: number, pricing: BroadcastPricing): number {
  return Math.max(pricing.min_charge, recipients * pricing.price_per_recipient)
}

// ── Eligibility ─────────────────────────────────────────────────────────────

export interface BroadcastEligibility {
  asPublisher:  boolean                              // verified event publisher
  asRestaurants: Array<{ id: string; name: string }> // approved/active restaurants owned
  blocked:      boolean
}

// Broadcasting is an admin-granted capability, OFF by default
// (supabase-broadcast-capability.sql):
//   - as a publisher with the organiser Diffusion module (M3);
//   - on behalf of a restaurant they own (restaurants.customer_id) that is
//     active or approved, not deleted, with the restaurant Diffusion module.
// customers.broadcast_blocked overrides both. Any read error leaves the
// caller ineligible — this gate fails closed.
export async function getBroadcastEligibility(customerId: string): Promise<BroadcastEligibility> {
  const { data: customer } = await supabaseAdmin
    .from('customers')
    .select('id, organizer_modules, broadcast_blocked')
    .eq('id', customerId)
    .maybeSingle()

  // M3: the Diffusion module replaces the broadcast_enabled flags.
  const blocked = !!customer?.broadcast_blocked
  const asPublisher = !!customer && !blocked && ((customer.organizer_modules as string[] | null) ?? []).includes('broadcast')

  const { data: rests } = await supabaseAdmin
    .from('restaurants')
    .select('id, name, status, deleted_at')
    .eq('customer_id', customerId)
    .contains('modules', ['broadcast'])
  const asRestaurants = ((rests ?? []) as Array<{ id: string; name: string; status: string | null; deleted_at: string | null }>)
    .filter(r => !r.deleted_at && (r.status === 'active' || r.status === 'approved'))
    .map(r => ({ id: r.id, name: r.name }))

  return {
    asPublisher,
    asRestaurants: !customer || blocked ? [] : asRestaurants,
    blocked,
  }
}

// Whether a broadcast row's sender is still allowed to send it. Re-checked at
// fan-out time so a capability revoked (or a block added) between payment and
// send stops the broadcast.
export async function senderCanBroadcast(b: {
  sender_id:     string
  sender_type:   string
  restaurant_id: string | null
}): Promise<boolean> {
  const e = await getBroadcastEligibility(b.sender_id)
  if (b.sender_type === 'restaurant') {
    return !!b.restaurant_id && e.asRestaurants.some(r => r.id === b.restaurant_id)
  }
  return e.asPublisher
}

// 1 broadcast / sender / 24h. Counts paid+sending+sent rows so a failed
// payment doesn't lock the sender out for the day.
export async function hasRecentBroadcast(customerId: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const { data } = await supabaseAdmin
    .from('broadcasts')
    .select('id')
    .eq('sender_id', customerId)
    .in('status', ['paid', 'sending', 'sent'])
    .gte('created_at', since)
    .limit(1)
  return (data ?? []).length > 0
}

// ── Fan-out (rate-limited Promise.allSettled batches) ───────────────────────

interface FanoutInput {
  phone:      string
  message:    string
  /** Recipient's customer id when the caller resolved one — logged per row. */
  customerId?: string | null
  /** Meta template for a recipient outside the 24-hour window. */
  template?:   TemplateSpec
}

// `opts` sets the message-log context for the whole wave (broadcast,
// subscription_alert, direct_message, event_update…). Per-item customerId
// wins over the wave-level one so a fan-out attributes each row correctly.
export async function fanoutBatched(
  items: FanoutInput[],
  opts: SendOptions = {},
): Promise<{ ok: number; failed: number }> {
  let ok = 0
  let failed = 0
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const slice = items.slice(i, i + BATCH_SIZE)
    const results = await Promise.allSettled(
      slice.map(item => sendWhatsApp(item.phone, item.message, {
        ...opts,
        customerId: item.customerId ?? opts.customerId ?? null,
        ...(item.template ? { template: item.template } : {}),
      })),
    )
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value.ok) ok++
      else failed++
    }
    if (i + BATCH_SIZE < items.length) {
      await new Promise(res => setTimeout(res, BATCH_DELAY_MS))
    }
  }
  return { ok, failed }
}

// ── Event-approval notifications ────────────────────────────────────────────

interface EventForNotify {
  id:           string
  title:        string
  date:         string
  time:         string | null
  end_date:     string | null
  end_time:     string | null
  venue:        string | null
  city:         string
  category:     string
  price:        number | null
  ticket_price: number | null
}

function formatEventLine(e: EventForNotify, lang: Lang): string {
  const price = e.ticket_price ?? e.price
  const priceLine = price && price > 0
    ? `🎫 ${formatFCFA(Number(price))}`
    : `🎫 ${pickLang('Gratuit', 'Free', lang)}`
  // `categoryLabelBilingual` returns e.g. "👶 Enfants / 👶 Kids" — we strip
  // to the half matching `lang` so the badge stays single-language.
  const catBi = categoryLabelBilingual(e.category)
  const catParts = catBi.split(' / ')
  const cat = catParts.length === 2 ? (lang === 'en' ? catParts[1] : catParts[0]) : catBi
  const lines = [
    pickLang(`🎉 *Nouvel événement à ${e.city}!*`, `🎉 *New event in ${e.city}!*`, lang),
    ``,
    e.title,
    `📅 ${formatEventWhen(e, lang, 'card')}`,
  ]
  if (e.venue) lines.push(`📍 ${e.venue}`)
  lines.push(priceLine)
  lines.push(`🏷️ ${cat}`)
  lines.push('')
  lines.push(`${pickLang('Voir les détails', 'See details', lang)}: ${BASE_URL}/events/${e.id}`)
  lines.push('')
  lines.push(pickLang(
    `Envoyez 'desabonner' pour ne plus recevoir ces notifications.`,
    `Send 'unsubscribe' to stop receiving these notifications.`,
    lang,
  ))
  return lines.join('\n')
}

// nouvel_evenement: city, title, when, "venue, price".
function eventAlertTemplate(e: EventForNotify, lang: Lang): TemplateSpec {
  const price = e.ticket_price ?? e.price
  const priceText = price && price > 0 ? formatFCFA(Number(price)) : pickLang('Gratuit', 'Free', lang)
  return tpl.nouvelEvenement(e.city, e.title, formatEventWhen(e, lang, 'card'), [e.venue, priceText].filter(Boolean).join(', '), e.id)
}

// The "event just went live" alert, as the Alertes événements setting says
// (lib/eventAlerts.ts): at once in "À chaque événement" mode, or for an
// event à la une when that option is on; otherwise it waits for the weekly
// digest. skipped = 'weekly' when nothing was sent for that reason.
export async function notifyEventSubscribersIfDue(event: EventForNotify): Promise<{
  recipient_count: number; ok: number; failed: number; skipped?: 'weekly'
}> {
  const { getEventAlerts } = await import('@/lib/eventAlertsServer')
  const { alertNow } = await import('@/lib/eventAlerts')
  const { data } = await supabaseAdmin.from('events').select('is_featured').eq('id', event.id).maybeSingle()
  if (!alertNow(await getEventAlerts(), data?.is_featured === true)) {
    return { recipient_count: 0, ok: 0, failed: 0, skipped: 'weekly' }
  }
  return notifyEventSubscribers(event)
}

// Fan-out wrapper for the "event was just approved" path. Looks up
// matching subscribers, applies the per-event cap, sends via batched
// WhatsApp, and returns counts so the caller can write an audit row.
export async function notifyEventSubscribers(event: EventForNotify): Promise<{
  recipient_count: number
  ok:              number
  failed:          number
}> {
  const subs = await findMatchingSubscribers({
    city: event.city,
    category: event.category,
    limit: MAX_PER_EVENT_NOTIFICATION,
  })
  if (subs.length === 0) return { recipient_count: 0, ok: 0, failed: 0 }

  // Each subscriber gets the message rendered in their preferred_language.
  // Cheap because formatEventLine is pure string assembly (no I/O).
  const items = subs
    .filter(s => s.customers?.phone)
    .map(s => {
      const lang = normalizeLang(s.customers!.preferred_language)
      return {
        phone:      s.customers!.phone,
        message:    formatEventLine(event, lang),
        customerId: s.customer_id ?? null,
        template:   { ...eventAlertTemplate(event, lang), lang },
      }
    })

  const { ok, failed } = await fanoutBatched(items, {
    context: 'subscription_alert', relatedId: event.id,
  })
  return { recipient_count: items.length, ok, failed }
}

// ── Broadcast message formatter ─────────────────────────────────────────────

interface BroadcastForFormat {
  title:         string
  message:       string
  sender_name:   string
  restaurant_name?: string | null
  organization?: string | null
  sender_type:   'publisher' | 'restaurant'
}

// The broadcast body/title are sender-authored free text and are sent as-is;
// only the wrapper (header + unsubscribe footer) is localized to the
// recipient's language. The unsubscribe keyword follows lang too — the router
// accepts both 'desabonner' and 'unsubscribe'.
export function formatBroadcastMessage(b: BroadcastForFormat, lang: Lang = 'fr'): string {
  const lines: string[] = []
  lines.push(pickLang(`📢 *Message de ${b.sender_name}*`, `📢 *Message from ${b.sender_name}*`, lang))
  if (b.sender_type === 'restaurant' && b.restaurant_name) {
    lines.push(`🏪 ${b.restaurant_name}`)
  } else if (b.sender_type === 'publisher' && b.organization) {
    lines.push(`🎉 ${b.organization}`)
  }
  if (b.title) {
    lines.push('')
    lines.push(`*${b.title}*`)
  }
  lines.push('')
  lines.push(b.message)
  lines.push('')
  lines.push('—')
  lines.push(pickLang(
    `Envoyez 'desabonner' pour ne plus recevoir ces messages.`,
    `Send 'unsubscribe' to stop receiving these messages.`, lang))
  return lines.join('\n')
}
