// "Alertes événements" (Admin → Plateforme, super admin): how subscribers
// hear about new events. Pure rules, no database — lib/eventAlertsServer.ts
// reads / saves them (platform_settings 'event_alerts', audited) and sends.
//
//   mode 'weekly' (default): one digest per city, on `day` at `time`
//                            (Douala time, UTC+1, no daylight saving)
//   mode 'each':             one alert per event when it goes live
//   featured_immediate:      an event "à la une" (is_featured) is announced
//                            at once, in both modes (default on)
//
// Outside the 24-hour window each message is a Meta marketing template
// (~14 FCFA): the cost estimate shown next to the setting assumes the
// worst case, every message outside the window.

export type EventAlertMode = 'weekly' | 'each'

export interface EventAlertSettings {
  mode: EventAlertMode
  day: number                 // 0 = Sunday … 6 = Saturday
  time: string                // "HH:MM", Douala time
  featured_immediate: boolean
}

export const DEFAULT_EVENT_ALERTS: EventAlertSettings = { mode: 'weekly', day: 4, time: '10:00', featured_immediate: true }

// Meta's marketing rate for Cameroon (Rest of Africa, $0.0225), in FCFA.
export const MARKETING_FCFA_PER_MESSAGE = 14
export const DOUALA_UTC_OFFSET_H = 1

export const DAY_LABELS: { fr: string; en: string }[] = [
  { fr: 'Dimanche', en: 'Sunday' }, { fr: 'Lundi', en: 'Monday' }, { fr: 'Mardi', en: 'Tuesday' },
  { fr: 'Mercredi', en: 'Wednesday' }, { fr: 'Jeudi', en: 'Thursday' }, { fr: 'Vendredi', en: 'Friday' }, { fr: 'Samedi', en: 'Saturday' },
]

export type AlertValidation = { ok: true; settings: EventAlertSettings } | { ok: false; error: string; field: keyof EventAlertSettings }

export function validateEventAlerts(raw: unknown): AlertValidation {
  const r = (raw ?? {}) as Partial<Record<keyof EventAlertSettings, unknown>>
  const mode = r.mode ?? DEFAULT_EVENT_ALERTS.mode
  if (mode !== 'weekly' && mode !== 'each') return { ok: false, error: 'Mode inconnu / Unknown mode', field: 'mode' }
  const day = r.day === undefined ? DEFAULT_EVENT_ALERTS.day : Number(r.day)
  if (!Number.isInteger(day) || day < 0 || day > 6) return { ok: false, error: 'Jour invalide / Invalid day', field: 'day' }
  const time = r.time === undefined ? DEFAULT_EVENT_ALERTS.time : String(r.time)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { ok: false, error: 'Heure invalide (HH:MM) / Invalid time (HH:MM)', field: 'time' }
  const fi = r.featured_immediate === undefined ? DEFAULT_EVENT_ALERTS.featured_immediate : r.featured_immediate
  if (typeof fi !== 'boolean') return { ok: false, error: 'Valeur invalide / Invalid value', field: 'featured_immediate' }
  return { ok: true, settings: { mode, day, time, featured_immediate: fi } }
}

// Does an event that just went live get its own alert now?
export function alertNow(s: EventAlertSettings, isFeatured: boolean): boolean {
  return s.mode === 'each' || (s.featured_immediate && isFeatured)
}

// Douala wall-clock for a UTC instant.
function doualaClock(now: Date): Date {
  return new Date(now.getTime() + DOUALA_UTC_OFFSET_H * 3600_000)
}

// The digest slot of the week containing `now` (weeks start on Sunday, Douala
// time): its key ("2026-12-13" = that Sunday) and its UTC instant.
export function digestSlot(s: Pick<EventAlertSettings, 'day' | 'time'>, now: Date): { week: string; at: Date } {
  const local = doualaClock(now)
  const sunday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - local.getUTCDay()))
  const [h, m] = s.time.split(':').map(Number)
  const atLocal = Date.UTC(sunday.getUTCFullYear(), sunday.getUTCMonth(), sunday.getUTCDate() + s.day, h, m)
  return { week: sunday.toISOString().slice(0, 10), at: new Date(atLocal - DOUALA_UTC_OFFSET_H * 3600_000) }
}

// Weekly mode: is this week's digest due and not yet sent? The cron runs
// every 10 minutes; a slot missed by a few hours still goes out the same
// week, never twice (lastWeek = the week key of the last digest sent).
export function digestDue(s: EventAlertSettings, now: Date, lastWeek: string | null): { due: boolean; week: string } {
  const slot = digestSlot(s, now)
  return { due: s.mode === 'weekly' && now >= slot.at && lastWeek !== slot.week, week: slot.week }
}

// Monthly worst-case cost (every message outside the window).
export interface CostInput {
  subscribers: number               // active subscriptions, all cities
  citiesWithSubscribers: { city: string; subscribers: number; eventsLast30: number; featuredLast30: number }[]
}
export interface CostEstimate { messagesPerMonth: number; fcfaPerMonth: number }

export function estimateMonthlyCost(s: EventAlertSettings, input: CostInput): CostEstimate {
  const WEEKS = 30 / 7
  let messages = 0
  for (const c of input.citiesWithSubscribers) {
    if (s.mode === 'each') messages += c.subscribers * c.eventsLast30
    else {
      messages += c.subscribers * WEEKS
      if (s.featured_immediate) messages += c.subscribers * c.featuredLast30
    }
  }
  messages = Math.round(messages)
  return { messagesPerMonth: messages, fcfaPerMonth: messages * MARKETING_FCFA_PER_MESSAGE }
}
