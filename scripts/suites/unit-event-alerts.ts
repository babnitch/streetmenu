// "Alertes événements" rules, no database (lib/eventAlerts.ts):
//   - defaults: weekly, Thursday 10:00, featured immediate on
//   - validation: mode, day 0–6, HH:MM, boolean
//   - immediate alert: every event in "each" mode; in weekly mode only an
//     event à la une, and only when that option is on
//   - weekly slot in Douala time (UTC+1): due from the slot until the end of
//     the week, once per week
//   - monthly cost estimate

import {
  DEFAULT_EVENT_ALERTS, validateEventAlerts, alertNow, digestSlot, digestDue, estimateMonthlyCost, MARKETING_FCFA_PER_MESSAGE,
} from '@/lib/eventAlerts'
import { assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-event-alerts'

async function main(): Promise<void> {
  await step('defaults and validation', async () => {
    assertEq(DEFAULT_EVENT_ALERTS, { mode: 'weekly', day: 4, time: '10:00', featured_immediate: true }, 'weekly, Thursday 10:00, featured on')
    const ok = validateEventAlerts({})
    assertEq(ok.ok && ok.settings, DEFAULT_EVENT_ALERTS, 'empty → defaults')
    assertEq(['mode', 'day', 'time', 'featured_immediate'].map(f => {
      const bad = { mode: 'daily', day: 7, time: '25:00', featured_immediate: 'yes' } as Record<string, unknown>
      const v = validateEventAlerts({ [f]: bad[f] })
      return v.ok ? null : v.field
    }), ['mode', 'day', 'time', 'featured_immediate'], 'each bad value refused, by field')
  })

  await step('immediate alert', async () => {
    const weekly = DEFAULT_EVENT_ALERTS
    assertEq([alertNow(weekly, false), alertNow(weekly, true)], [false, true], 'weekly: only à la une')
    assertEq(alertNow({ ...weekly, featured_immediate: false }, true), false, 'weekly, option off: not even à la une')
    assertEq([alertNow({ ...weekly, mode: 'each' }, false), alertNow({ ...weekly, mode: 'each', featured_immediate: false }, false)], [true, true], 'each: every event')
  })

  await step('weekly slot in Douala time', async () => {
    // Thu 17 Dec 2026, 09:00 UTC = 10:00 Douala → the slot.
    const slot = digestSlot(DEFAULT_EVENT_ALERTS, new Date('2026-12-17T12:00:00Z'))
    assertEq([slot.week, slot.at.toISOString()], ['2026-12-13', '2026-12-17T09:00:00.000Z'], 'Thursday 10:00 Douala = 09:00 UTC, week of Sunday 13th')
    assertEq(digestDue(DEFAULT_EVENT_ALERTS, new Date('2026-12-17T08:59:00Z'), null).due, false, 'one minute early → not due')
    assertEq(digestDue(DEFAULT_EVENT_ALERTS, new Date('2026-12-17T09:00:00Z'), null).due, true, 'at the slot → due')
    assertEq(digestDue(DEFAULT_EVENT_ALERTS, new Date('2026-12-19T20:00:00Z'), null).due, true, 'missed slot, same week → still due')
    assertEq(digestDue(DEFAULT_EVENT_ALERTS, new Date('2026-12-19T20:00:00Z'), '2026-12-13').due, false, 'already sent this week → not again')
    assertEq(digestDue(DEFAULT_EVENT_ALERTS, new Date('2026-12-20T09:00:00Z'), '2026-12-13').due, false, 'next week before its slot → not due')
    assertEq(digestDue({ ...DEFAULT_EVENT_ALERTS, mode: 'each' }, new Date('2026-12-17T10:00:00Z'), null).due, false, '"each" mode → no digest')
    // Saturday 23:30 Douala = Saturday 22:30 UTC — still the same Douala week.
    assertEq(digestSlot({ day: 6, time: '23:30' }, new Date('2026-12-19T22:40:00Z')).at.toISOString(), '2026-12-19T22:30:00.000Z', 'late Saturday slot')
  })

  await step('cost estimate', async () => {
    const input = { subscribers: 30, citiesWithSubscribers: [
      { city: 'Douala', subscribers: 20, eventsLast30: 10, featuredLast30: 2 },
      { city: 'Yaoundé', subscribers: 10, eventsLast30: 4, featuredLast30: 0 },
    ] }
    const weekly = estimateMonthlyCost(DEFAULT_EVENT_ALERTS, input)
    assertEq(weekly.messagesPerMonth, Math.round(30 * 30 / 7 + 20 * 2), 'weekly: digests + featured alerts')
    assertEq(weekly.fcfaPerMonth, weekly.messagesPerMonth * MARKETING_FCFA_PER_MESSAGE, '× 14 FCFA')
    assertEq(estimateMonthlyCost({ ...DEFAULT_EVENT_ALERTS, mode: 'each' }, input).messagesPerMonth, 20 * 10 + 10 * 4, 'each: subscribers × events')
  })

  finish(SUITE)
}

void main()
