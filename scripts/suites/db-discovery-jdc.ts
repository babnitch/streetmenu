// Journal du Cameroun source in the nightly run, against the database, with
// a FAKE copy of the site (no network): its robots.txt, RSS feed and pages
// built from the trimmed real page (scripts/fixtures/jdc), in this run's
// test city.
//   - kind 'rss_jdc': the feed's event pages are read with the JdC reader
//   - facts + link only; lands in "Trouvés cette nuit" (status new); no
//     event is created
//   - an event already in the app (same title, city, day) is NOT found again
//     — the "Fally Ipupa 17 Dec must not appear twice" rule
//   - a second night: nothing new
//   - polite: the source's min_delay_ms (4 s) between two pages
// Before the SQL (rss_jdc kind, min_delay_ms): a warning, nothing checked.

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { sb, testName, RUN_ID } from '../testkit/env'
import { assert, assertEq, step, finish, warn } from '../testkit/assert'
import { makeEvent, futureDateISO } from '../testkit/fixtures'
import { teardown, track } from '../testkit/ledger'
import { startRun, runStep, type DiscoveryDeps, type FetchResult } from '@/lib/discovery/run'

const SUITE = 'db-discovery-jdc'
const CITY = testName('jdccity')
const DOMAIN = `jdc-${RUN_ID}.example`
const BASE = `https://${DOMAIN}`
const TEMPLATE = readFileSync(resolve(process.cwd(), 'scripts/fixtures/jdc/salon-yaounde.html'), 'utf8')
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']
const frDate = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return `Samedi, ${d} ${MONTHS[m - 1]} ${y}` }

// The real page header with another title, date and place.
const page = (title: string, iso: string, lieu: string) => TEMPLATE
  .replace(/Salon Africain de l&rsquo;Education \(SAED\) 2027/, title)
  .replace('Samedi, 13 février 2027', frDate(iso))
  .replace('Yaoundé, Cameroun', lieu)

async function main(): Promise<void> {
  try {
    // The live event the site lists again (our "Fally Ipupa 17 Dec").
    const live = await makeEvent({ label: 'jdc_live_concert', city: CITY, date: futureDateISO(11), isActive: true })
    const url = (slug: string) => `${BASE}/evenements/${slug}/`
    const pages: Record<string, string> = {
      [url('concert-live')]: page(live.title, futureDateISO(11), `${CITY}, Cameroun`),
      [url('nouveau-salon')]: page(`${RUN_ID} Salon de la musique`, futureDateISO(20), `Palais T, ${CITY}, Cameroun`),
      [url('ailleurs')]: page(`${RUN_ID} Fête ailleurs`, futureDateISO(21), 'Cameroun'),
    }
    const feed = `<rss><channel><link>${BASE}/evenements/</link>${Object.keys(pages).map(u => `<item><link>${u}</link></item>`).join('')}
      <item><link>${BASE}/evenements/</link></item></channel></rss>`
    const fetched: string[] = []
    const sleeps: number[] = []
    const site: DiscoveryDeps = {
      async fetchText(u): Promise<FetchResult | null> {
        fetched.push(u)
        if (u === `${BASE}/robots.txt`) return { status: 200, text: 'User-agent: *\nDisallow: /wp-admin/\n', finalUrl: u }
        if (u === `${BASE}/evenements/feed/`) return { status: 200, text: feed, finalUrl: u }
        const body = pages[u]
        return body == null ? { status: 404, text: '', finalUrl: u } : { status: 200, text: body, finalUrl: u }
      },
      sleep: async ms => { sleeps.push(ms) },
      cities: async () => [CITY],
      today: () => futureDateISO(0),
    }

    const { data: src, error: srcErr } = await sb.from('event_discovery_sources').insert({
      domain: DOMAIN, kind: 'rss_jdc', feed_url: `${BASE}/evenements/feed/`, status: 'approved', terms_note: 'test', min_delay_ms: 4000,
    } as never).select('id').single()
    if (srcErr || !src) {
      warn('rss_jdc source refused', `run the JdC SQL (kind rss_jdc + min_delay_ms), then re-run ${SUITE} — ${srcErr?.message}`)
      finish(SUITE)
      return
    }
    track('event_discovery_sources', (src as { id: string }).id)
    const sourceIds = [(src as { id: string }).id]

    let runId = ''
    await step('night 1: event pages read with the JdC reader', async () => {
      const s = await startRun(site, { sourceIds })
      runId = s.runId
      track('event_discovery_runs', runId)
      assertEq(s.pagesListed, 3, 'the 3 event pages (the list page left out)')
      let r = await runStep(site, { runId })
      for (let i = 0; i < 3 && !r.finished; i++) r = await runStep(site, { runId })
      assert(r.finished, 'run finished')
      const { data: ps } = await sb.from('event_discovery_pages').select('id').eq('run_id', runId)
      for (const p of ps ?? []) track('event_discovery_pages', p.id)
      assert(sleeps.some(ms => ms >= 3900), 'waited ~4 s between two pages', JSON.stringify(sleeps))
      assert(!fetched.includes(`${BASE}/evenements/`), 'the list page is never fetched')
    })

    await step('one new candidate; the event already in the app is not found again', async () => {
      const { data: c } = await sb.from('event_candidates').select('*').eq('run_id', runId)
      for (const x of c ?? []) track('event_candidates', x.id)
      assertEq((c ?? []).map(x => x.title), [`${RUN_ID} Salon de la musique`], 'only the new event')
      const n = c![0]
      assertEq([n.city, n.start_date, n.venue, n.category, n.status, n.start_time, n.price_fcfa, n.source_url],
        [CITY, futureDateISO(20), 'Palais T', 'Business', 'new', null, null, url('nouveau-salon')], 'facts + link, waiting in "Trouvés"')
      const { data: run } = await sb.from('event_discovery_runs').select('candidates_new, duplicates_skipped').eq('id', runId).single()
      assertEq([run?.candidates_new, run?.duplicates_skipped], [1, 1], 'one new, one duplicate (the live event)')
      const { count } = await sb.from('events').select('id', { count: 'exact', head: true }).eq('city', CITY)
      assertEq(count, 1, 'nothing published (only the test event)')
    })

    await step('night 2: nothing new', async () => {
      const s = await startRun(site, { sourceIds })
      track('event_discovery_runs', s.runId)
      let r = await runStep(site, { runId: s.runId })
      for (let i = 0; i < 3 && !r.finished; i++) r = await runStep(site, { runId: s.runId })
      const { data: ps } = await sb.from('event_discovery_pages').select('id').eq('run_id', s.runId)
      for (const p of ps ?? []) track('event_discovery_pages', p.id)
      const { data: run } = await sb.from('event_discovery_runs').select('candidates_new, duplicates_skipped').eq('id', s.runId).single()
      assertEq([run?.candidates_new, run?.duplicates_skipped], [0, 2], 'both known')
    })
  } catch (e) {
    assert(false, 'suite crashed', (e as Error).stack)
  } finally {
    await teardown()
  }
  finish(SUITE)
}

void main()
