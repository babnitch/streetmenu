// "Alertes événements" on the server: settings (platform_settings
// 'event_alerts', super admin, audited), the cost estimate, and the weekly
// digest (run from the 10-minute reconcile cron). Rules: lib/eventAlerts.ts.
// Under the local test guard the settings live in 'test_event_alerts', so
// tests never change the live setting.

import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { writeAudit } from '@/lib/audit'
import { testGuardPrefix } from '@/lib/testGuard'
import { pickLang, normalizeLang, type Lang } from '@/lib/whatsapp'
import { fanoutBatched } from '@/lib/subscriptions'
import { tpl } from '@/lib/whatsapp/templates'
import { formatEventDates, EVENT_DATE_COLUMNS, todayISO } from '@/lib/eventDate'
import { SITE_URL } from '@/lib/siteUrl'
import {
  DEFAULT_EVENT_ALERTS, validateEventAlerts, digestDue, estimateMonthlyCost,
  type EventAlertSettings, type AlertValidation, type CostEstimate, type CostInput,
} from '@/lib/eventAlerts'

const PREFIX = () => (testGuardPrefix() ? 'test_' : '')
const KEY = () => `${PREFIX()}event_alerts`
const LAST_KEY = () => `${PREFIX()}event_alerts_last_digest`
const AUDIT_ID = '00000000-0000-0000-0000-00000000a004'

export async function getEventAlerts(): Promise<EventAlertSettings> {
  const { data } = await supabaseAdmin.from('platform_settings').select('value').eq('key', KEY()).maybeSingle()
  const v = validateEventAlerts(data?.value ?? {})
  return v.ok ? v.settings : DEFAULT_EVENT_ALERTS
}

export async function setEventAlerts(raw: unknown, actor: { id: string; type: string }): Promise<AlertValidation> {
  const v = validateEventAlerts(raw)
  if (!v.ok) return v
  const before = await getEventAlerts()
  const { error } = await supabaseAdmin.from('platform_settings')
    .upsert({ key: KEY(), value: v.settings, updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) return { ok: false, error: error.message, field: 'mode' }
  await writeAudit({
    action: 'event_alerts_settings_changed', targetType: 'platform', targetId: AUDIT_ID,
    performedBy: actor.id, performedByType: actor.type, previousData: { ...before }, metadata: { ...v.settings },
  })
  return v
}

// ── Cost estimate ───────────────────────────────────────────────────────────
export async function costInput(): Promise<CostInput> {
  const { data: subs } = await supabaseAdmin.from('event_subscriptions').select('city').eq('is_active', true)
  const byCity = new Map<string, number>()
  for (const s of subs ?? []) byCity.set(s.city as string, (byCity.get(s.city as string) ?? 0) + 1)
  const since = new Date(Date.now() - 30 * 24 * 3600_000).toISOString()
  const { data: evs } = await supabaseAdmin.from('events').select('city, is_featured')
    .eq('is_active', true).gte('created_at', since).not('event_status', 'in', '(cancelled,rejected,pending)')
  const cities = Array.from(byCity.entries()).map(([city, subscribers]) => {
    const here = (evs ?? []).filter(e => e.city === city)
    return { city, subscribers, eventsLast30: here.length, featuredLast30: here.filter(e => e.is_featured === true).length }
  })
  return { subscribers: subs?.length ?? 0, citiesWithSubscribers: cities }
}

export async function eventAlertsCost(s: EventAlertSettings): Promise<CostEstimate & { input: CostInput }> {
  const input = await costInput()
  return { ...estimateMonthlyCost(s, input), input }
}

// ── Weekly digest ───────────────────────────────────────────────────────────
interface DigestEvent { id: string; title: string; city: string; category: string | null; venue: string | null; is_featured: boolean | null; date: string; time: string | null; end_date: string | null; end_time: string | null }

function plusDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// The city's events of the next 7 days (still on, public), featured first.
export async function weekEvents(city: string, now: Date = new Date()): Promise<DigestEvent[]> {
  const today = todayISO(now)
  const last = plusDays(today, 6)
  const { data } = await supabaseAdmin.from('events')
    .select(`id, title, city, category, venue, is_featured, ${EVENT_DATE_COLUMNS}`)
    .eq('city', city).eq('is_active', true).not('event_status', 'in', '(cancelled,rejected,pending)')
    .lte('date', last).or(`date.gte.${today},end_date.gte.${today}`)
    .order('date', { ascending: true }).limit(100)
  const rows = (data ?? []) as unknown as DigestEvent[]
  return rows.sort((a, b) => Number(b.is_featured === true) - Number(a.is_featured === true) || a.date.localeCompare(b.date))
}

export function digestText(city: string, events: DigestEvent[], lang: Lang): string {
  const lines = events.slice(0, 8).map(e => `• *${e.title}* — ${formatEventDates(e, lang, 'compact')}${e.venue ? ` — ${e.venue}` : ''}`)
  return [
    pickLang(`🎉 *Cette semaine à ${city}* (${events.length})`, `🎉 *This week in ${city}* (${events.length})`, lang),
    ``,
    ...lines,
    ...(events.length > 8 ? [pickLang(`… et ${events.length - 8} autre(s)`, `… and ${events.length - 8} more`, lang)] : []),
    ``,
    pickLang(`Tout le programme : ${SITE_URL}/events?city=${encodeURIComponent(city)}`, `Full programme: ${SITE_URL}/events?city=${encodeURIComponent(city)}`, lang),
    ``,
    pickLang(`Envoyez 'desabonner' pour ne plus recevoir ces alertes.`, `Send 'unsubscribe' to stop these alerts.`, lang),
  ].join('\n')
}

export function digestHighlights(events: DigestEvent[], lang: Lang): string {
  return events.slice(0, 3).map(e => `${e.title} (${formatEventDates(e, lang, 'compact')})`).join(', ')
}

export interface DigestRun { ran: boolean; week: string; cities: number; recipients: number; ok: number; failed: number }

// Sends this week's digest when it is due (weekly mode). `cities` limits it
// (tests); `force` ignores the schedule and the once-a-week guard (tests).
export async function runWeeklyDigest(now: Date = new Date(), opts: { cities?: string[]; force?: boolean } = {}): Promise<DigestRun> {
  const s = await getEventAlerts()
  const { data: last } = await supabaseAdmin.from('platform_settings').select('value').eq('key', LAST_KEY()).maybeSingle()
  const lastWeek = (last?.value as { week?: string } | null)?.week ?? null
  const { due, week } = digestDue(s, now, lastWeek)
  const out: DigestRun = { ran: false, week, cities: 0, recipients: 0, ok: 0, failed: 0 }
  if (!due && !opts.force) return out
  // Claim the week first: a crash halfway never sends the digest twice.
  if (!opts.force) {
    await supabaseAdmin.from('platform_settings')
      .upsert({ key: LAST_KEY(), value: { week, at: now.toISOString() }, updated_at: now.toISOString() }, { onConflict: 'key' })
  }
  out.ran = true

  let q = supabaseAdmin.from('event_subscriptions')
    .select('customer_id, city, categories, customers(phone, preferred_language)').eq('is_active', true)
  if (opts.cities) q = q.in('city', opts.cities)
  const { data: subs } = await q
  const rows = (subs ?? []) as unknown as { customer_id: string | null; city: string; categories: string[] | null; customers: { phone: string; preferred_language: string | null } | null }[]
  const cities = Array.from(new Set(rows.map(r => r.city)))
  for (const city of cities) {
    const events = await weekEvents(city, now)
    if (events.length === 0) continue
    out.cities++
    const items = rows.filter(r => r.city === city && r.customers?.phone).flatMap(r => {
      const mine = r.categories?.length ? events.filter(e => e.category && r.categories!.includes(e.category)) : events
      if (mine.length === 0) return []
      const lang = normalizeLang(r.customers!.preferred_language)
      return [{
        phone: r.customers!.phone, message: digestText(city, mine, lang), customerId: r.customer_id,
        template: { ...tpl.evenementsSemaine(city, mine.length, digestHighlights(mine, lang)), lang },
      }]
    })
    const res = await fanoutBatched(items, { context: 'subscription_alert' })
    out.recipients += items.length; out.ok += res.ok; out.failed += res.failed
  }
  await writeAudit({
    action: 'event_alerts_digest_sent', targetType: 'platform', targetId: AUDIT_ID, performedByType: 'system',
    metadata: { week, cities: out.cities, recipients: out.recipients, ok: out.ok, failed: out.failed, forced: !!opts.force },
  })
  console.log(`[event-alerts] digest week=${week} cities=${out.cities} recipients=${out.recipients} ok=${out.ok} failed=${out.failed}`)
  return out
}
