'use client'

import { useLanguage } from '@/lib/languageContext'
import { eventCategoryIcon } from '@/lib/categoryLabels'

// The date tile of an event without a photo: the day big, the month short,
// the category's emoji. `dark` = on a dark background (À la une banner).
export default function DateTile({ day, category, dark = false, className = '' }: {
  day: string            // YYYY-MM-DD
  category: string | null
  dark?: boolean
  className?: string
}) {
  const { locale } = useLanguage()
  const d = new Date(`${day}T00:00:00Z`)
  const month = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'fr-FR', { month: 'short', timeZone: 'UTC' })
    .format(d).replace('.', '').toUpperCase()
  return (
    <div aria-hidden="true"
      className={`w-14 flex-shrink-0 rounded-xl flex flex-col items-center justify-center text-center py-2 ${dark ? 'bg-white/15 text-white' : 'bg-surface-muted text-ink-primary'} ${className}`}>
      <span className="text-xl font-black leading-none">{Number(day.slice(8))}</span>
      <span className={`text-[10px] font-bold mt-0.5 ${dark ? 'text-white/90' : 'text-brand-darker'}`}>{month}</span>
      <span className="text-base leading-none mt-1">{eventCategoryIcon(category)}</span>
    </div>
  )
}
