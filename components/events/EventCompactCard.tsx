'use client'

import Link from 'next/link'
import DateTile from '@/components/events/DateTile'

// An event WITHOUT a photo in a horizontal row (home "Ce week-end" /
// "Événements populaires", /events "Cette semaine"): a date tile (day, month,
// category emoji) then title, venue, price. No poster box, title once.
// Callers keep the poster card for events with a photo, and Mode éco rows.

export const compactCardClass =
  'flex-shrink-0 w-64 snap-start flex gap-3 bg-white rounded-2xl border border-divider p-3 shadow-sm hover:shadow-md transition-shadow'

export interface CompactEvent {
  day: string                 // YYYY-MM-DD shown in the tile
  category: string | null
  title: string
  venue?: string | null
  /** Price and/or "Sponsorisé" — one short line. */
  meta?: string | null
}

/** The inside of the card, for a caller that brings its own link (promo tracking). */
export function EventCompactBody({ day, category, title, venue, meta }: CompactEvent) {
  return (
    <>
      <DateTile day={day} category={category} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-ink-primary leading-tight line-clamp-2">{title}</p>
        {venue && <p className="text-xs text-ink-tertiary truncate mt-0.5">📍 {venue}</p>}
        {meta && <p className="text-xs font-semibold text-brand-dark mt-0.5">{meta}</p>}
      </div>
    </>
  )
}

export default function EventCompactCard({ href, ...e }: CompactEvent & { href: string }) {
  return <Link href={href} className={compactCardClass}><EventCompactBody {...e} /></Link>
}
