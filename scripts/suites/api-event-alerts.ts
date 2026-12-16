// Admin → Plateforme → "Alertes événements" (GET/PUT
// /api/admin/platform/event-alerts, lib/eventAlertsServer.ts):
//   - super admin only
//   - defaults + cost estimate; a bad value → 400 by field; a save is
//     audited old → new
//   - weekly mode: a new event that isn't à la une waits for the digest;
//     one à la une goes out at once; "each" mode: every event at once
//   - the digest: one message per subscriber with the city's events of the
//     week, the evenements_semaine template attached, once per week
//
// The local test server keeps its own 'test_event_alerts' row. Subscribers
// live in a city name only this run uses, so no real subscriber can match.
// 🔴 Nothing reaches Twilio / Meta: globalThis.fetch answers them locally.

import { sb, testName } from '../testkit/env'
import { assert, assertEq, step, finish } from '../testkit/assert'
import { api, adminCookie, customerCookie } from '../testkit/session'
import { makeCustomer, makeEvent, futureDateISO } from '../testkit/fixtures'
import { teardown, track } from '../testkit/ledger'

const SUITE = 'api-event-alerts'
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (url.includes('api.twilio.com')) return new Response(JSON.stringify({ sid: `SM_EA_${Date.now()}`, status: 'queued' }), { status: 201 })
  if (url.includes('graph.facebook.com')) return new Response(JSON.stringify({ messages: [{ id: `wamid.ea.${Date.now()}` }] }), { status: 200 })
  return realFetch(input as RequestInfo, init)
}) as typeof fetch

interface Body { error?: string; field?: string; settings?: Record<string, unknown>; cost?: { messagesPerMonth: number; fcfaPerMonth: number; input?: unknown } }

async function main(): Promise<void> {
  const url = '/api/admin/platform/event-alerts'
  try {
    const admin = await adminCookie()
    const put = (body: unknown) => api<Body>(url, { method: 'PUT', cookie: admin, body })

    await step('super admin only', async () => {
      assertEq((await api(url)).status, 401, 'no session → 401')
      const c = await makeCustomer({ name: 't_alerts_customer' })
      assertEq((await api(url, { cookie: customerCookie(c) })).status, 401, 'customer → 401')
    })

    await step('defaults, cost, validation, audit', async () => {
      await sb.from('platform_settings').delete().eq('key', 'test_event_alerts')
      const g = await api<Body>(url, { cookie: admin })
      assertEq([g.status, g.body.settings], [200, { mode: 'weekly', day: 4, time: '10:00', featured_immediate: true }], 'defaults')
      assert(typeof g.body.cost?.fcfaPerMonth === 'number', 'cost estimate given')
      const bad = await put({ mode: 'weekly', time: '9h' })
      assertEq([bad.status, bad.body.field], [400, 'time'], 'bad time → 400')
      const ok = await put({ mode: 'each', day: 5, time: '18:30', featured_immediate: false })
      assertEq([ok.status, ok.body.settings?.mode], [200, 'each'], 'saved')
      const { data: a } = await sb.from('audit_log').select('previous_data, metadata').eq('action', 'event_alerts_settings_changed')
        .order('created_at', { ascending: false }).limit(1)
      assertEq([(a?.[0]?.previous_data as { mode?: string })?.mode, (a?.[0]?.metadata as { mode?: string })?.mode], ['weekly', 'each'], 'audited old → new')
    })

    const city = testName('alertcity')
    const sub = await makeCustomer({ name: 't_alerts_sub', city })
    const { data: srow, error } = await sb.from('event_subscriptions').insert({ customer_id: sub.id, city, is_active: true } as never).select('id').single()
    if (error || !srow) throw new Error(`subscription: ${error?.message}`)
    track('event_subscriptions', (srow as { id: string }).id)
    const ev = await makeEvent({ label: 'alerts_ev', city, isActive: true, date: futureDateISO(2) })
    const { notifyEventSubscribersIfDue } = await import('@/lib/subscriptions')
    const forNotify = { id: ev.id, title: ev.title, date: futureDateISO(2), time: null, end_date: null, end_time: null, venue: null, city, category: 'concert', price: 0, ticket_price: 0 }

    await step('immediate alerts follow the setting', async () => {
      const each = await notifyEventSubscribersIfDue(forNotify)
      assertEq([each.recipient_count, each.skipped], [1, undefined], '"each" → sent at once')
      await put({ mode: 'weekly', day: 4, time: '10:00', featured_immediate: true })
      const weekly = await notifyEventSubscribersIfDue(forNotify)
      assertEq([weekly.recipient_count, weekly.skipped], [0, 'weekly'], 'weekly, not à la une → waits')
      await sb.from('events').update({ is_featured: true }).eq('id', ev.id)
      assertEq((await notifyEventSubscribersIfDue(forNotify)).recipient_count, 1, 'weekly, à la une → at once')
      await put({ mode: 'weekly', day: 4, time: '10:00', featured_immediate: false })
      assertEq((await notifyEventSubscribersIfDue(forNotify)).skipped, 'weekly', 'à la une but option off → waits')
    })

    await step('weekly digest', async () => {
      const { runWeeklyDigest } = await import('@/lib/eventAlertsServer')
      const before = new Date()
      const r = await runWeeklyDigest(new Date(), { cities: [city], force: true })
      assertEq([r.ran, r.cities, r.recipients], [true, 1, 1], 'one city, one subscriber')
      const { data: logs } = await sb.from('message_log').select('id, body, context').eq('to_number', sub.phone).gte('created_at', before.toISOString())
      for (const l of logs ?? []) track('message_log', l.id as string)
      const digest = (logs ?? []).find(l => /Cette semaine|This week/.test(String(l.body)))
      assert(!!digest && String(digest.body).includes(ev.title), 'digest lists the event')
      assertEq(digest?.context, 'subscription_alert', 'logged as a subscription alert')
    })
  } catch (e) {
    assert(false, 'suite crashed', (e as Error).stack)
  } finally {
    await sb.from('platform_settings').delete().in('key', ['test_event_alerts', 'test_event_alerts_last_digest'])
    await teardown()
  }
  finish(SUITE)
}

void main()
