// Journal du Cameroun's agenda (agenda.journalducameroun.com) — pure, no
// network. Its event pages carry no schema.org Event data: the facts are in
// the page header — a category badge, the title (h1), a "Date" block
// ("Samedi, 19 décembre 2026") and a "Lieu" block ("Yaoundé, Cameroun" or
// "Palais des sports, Yaoundé, Cameroun"). Only those FACTS and the link are
// kept: never the description, never an image. Time and price aren't in
// that block, so they stay empty for the admin to fill in.
// A page whose place names none of our cities ("Cameroun" alone) is skipped.

import { decodeEntities, cityInText, mapCategory, type FoundEvent } from './parse'

export const JDC_KIND = 'rss_jdc'

const MONTHS: Record<string, number> = {
  janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8,
  septembre: 9, octobre: 10, novembre: 11, decembre: 12,
}
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const text = (html: string | undefined | null): string | null => {
  if (!html) return null
  const t = decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
  return t || null
}

/** "Samedi, 19 décembre 2026" → "2026-12-19" (null when it isn't a date). */
export function frenchDate(s: string | null): string | null {
  if (!s) return null
  const m = fold(s).match(/(\d{1,2})(?:er)?\s+([a-z]+)\s+(\d{4})/)
  if (!m) return null
  const month = MONTHS[m[2]]
  const day = Number(m[1])
  if (!month || day < 1 || day > 31) return null
  const iso = `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  const d = new Date(`${iso}T00:00:00Z`)
  return d.getUTCDate() === day ? iso : null
}

// The value under one of the page's <h4> labels ("Date", "Lieu").
function block(html: string, label: string): string | null {
  const m = html.match(new RegExp(`<h4[^>]*>\\s*${label}\\s*</h4>\\s*<p[^>]*>([\\s\\S]*?)</p>`, 'i'))
  return text(m?.[1])
}

/** Only event pages: /evenements/<slug>/ on the agenda site. */
export function isJdcEventUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return /^\/evenements\/[^/]+\/?$/.test(u.pathname)
  } catch { return false }
}

/** The facts of one agenda page, or null (no date, none of our cities…). */
export function parseJdcEvent(html: string, pageUrl: string, cities: string[]): FoundEvent | null {
  if (!isJdcEventUrl(pageUrl)) return null
  const title = text(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1])?.slice(0, 140) ?? null
  const date = frenchDate(block(html, 'Date'))
  if (!title || !date) return null
  const lieu = block(html, 'Lieu')
  const city = cityInText(lieu, cities) ?? cityInText(title, cities)
  if (!city) return null

  // "Palais des sports, Yaoundé, Cameroun" → "Palais des sports".
  const venue = (lieu ?? '').split(',').map(p => p.trim())
    .filter(p => p && !/^cameroun$/i.test(p) && !cityInText(p, [city]))
    .join(', ').slice(0, 120) || null
  const badge = text(html.match(/fa-tag[^>]*><\/i>\s*<span>([\s\S]*?)<\/span>/i)?.[1])

  return {
    title, start_date: date, start_time: null, end_date: null, end_time: null,
    venue, city, category: mapCategory(badge), price_fcfa: null, price_is_from: false,
    organiser_name: null, organiser_url: null, ticket_url: pageUrl,
  }
}
