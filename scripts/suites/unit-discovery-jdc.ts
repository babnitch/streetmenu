// Journal du Cameroun agenda reader, no network (lib/discovery/jdc.ts), on
// trimmed copies of real pages (scripts/fixtures/jdc — header only):
//   - facts from the page header: title, date (French), city, venue,
//     category badge; no time / price / organiser / description
//   - "Cameroun" alone → skipped; a city in the title is enough
//   - only /evenements/<slug>/ pages, from the RSS feed
//   - French dates, including "1er" and impossible days

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { parseJdcEvent, frenchDate, isJdcEventUrl } from '@/lib/discovery/jdc'
import { parseRssItems, decodeEntities } from '@/lib/discovery/parse'
import { assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-discovery-jdc'
const fx = (f: string) => readFileSync(resolve(process.cwd(), 'scripts/fixtures/jdc', f), 'utf8')
const CITIES = ['Douala', 'Yaoundé']
const URL_SALON = 'https://agenda.journalducameroun.com/evenements/salon-africain-de-leducation-saed-2027/'
const URL_BEACH = 'https://agenda.journalducameroun.com/evenements/finales-nationales-de-beach-volley/'

async function main(): Promise<void> {
  await step('a real page: the facts of its header', async () => {
    const f = parseJdcEvent(fx('salon-yaounde.html'), URL_SALON, CITIES)
    assertEq(f, {
      title: 'Salon Africain de l’Education (SAED) 2027', start_date: '2027-02-13', start_time: null, end_date: null, end_time: null,
      venue: null, city: 'Yaoundé', category: 'Business', price_fcfa: null, price_is_from: false,
      organiser_name: null, organiser_url: null, ticket_url: URL_SALON,
    }, 'title, date, city, category; nothing else')
  })

  await step('place: "Cameroun" alone skipped, venue kept, city from the title', async () => {
    assertEq(parseJdcEvent(fx('cameroun-only.html'), URL_BEACH, CITIES), null, '"Cameroun" → not ours')
    const withVenue = fx('salon-yaounde.html').replace('Yaoundé, Cameroun', 'Palais des sports, Yaoundé, Cameroun')
    const v = parseJdcEvent(withVenue, URL_SALON, CITIES)
    assertEq([v?.venue, v?.city], ['Palais des sports', 'Yaoundé'], 'venue before the city')
    const titled = fx('cameroun-only.html').replace(/Finales nationales de Beach-Volley/, 'Douala Fiesta')
    assertEq(parseJdcEvent(titled, URL_BEACH, CITIES)?.city, 'Douala', 'city named in the title')
    assertEq(parseJdcEvent(fx('salon-yaounde.html'), 'https://agenda.journalducameroun.com/evenements/', CITIES), null, 'the list page is not an event')
    assertEq(parseJdcEvent(fx('salon-yaounde.html').replace(/13 février 2027/, 'bientôt'), URL_SALON, CITIES), null, 'no date → skipped')
  })

  await step('feed: event pages only', async () => {
    const items = parseRssItems(fx('feed.xml'), 'agenda.journalducameroun.com').map(i => i.url).filter(isJdcEventUrl)
    assertEq(items.length, 3, 'three event pages from the trimmed feed')
    assertEq([isJdcEventUrl(URL_SALON), isJdcEventUrl('https://agenda.journalducameroun.com/evenements/'), isJdcEventUrl(`${URL_SALON}feed/`)],
      [true, false, false], 'only /evenements/<slug>/')
  })

  await step('French dates and entities', async () => {
    assertEq([frenchDate('Samedi, 19 décembre 2026'), frenchDate('Vendredi, 1er janvier 2027'), frenchDate('Mardi, 29 février 2028')],
      ['2026-12-19', '2027-01-01', '2028-02-29'], 'parsed')
    assertEq([frenchDate('31 février 2027'), frenchDate('19 décembre'), frenchDate(null)], [null, null, null], 'impossible / incomplete → null')
    assertEq(decodeEntities('l&rsquo;Education &laquo;x&raquo;'), 'l’Education «x»', 'named entities')
  })

  finish(SUITE)
}

void main()
