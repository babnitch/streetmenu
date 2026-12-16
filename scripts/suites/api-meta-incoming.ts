// The Meta WhatsApp webhook end to end (app/api/whatsapp/meta).
//
// Needs the local test server started with the Meta test variables:
//   META_APP_SECRET=metatest META_WEBHOOK_VERIFY_TOKEN=metaverify
//   META_WA_TOKEN=metatoken META_WA_PHONE_NUMBER_ID=0
//   META_GRAPH_BASE=http://localhost:3998
// This suite stands in for Meta's Graph API on port 3998: media lookups,
// file downloads and read receipts land here, never at Meta.
//
//   - GET verification: our token → the challenge; anything else → 403
//   - unsigned / badly signed POST → 403, nothing handled
//   - a text message reaches the bot (reply logged), the 24-hour window is
//     recorded, the message is marked read
//   - the same message id twice → handled once
//   - photo + "menu" and PDF + "carte" → menu files, via the media id
//   - a button tap counts as its id
//   - statuses update message_log (delivered, then failed 131047)
//   - the admin message log filters by provider and shows the template
//
// Every phone is +999. Bot replies still go out through the current
// provider and fail harmlessly; the message_log row is what we read.

import { createHmac } from 'crypto'
import { createServer, type Server } from 'http'
import { sb, RUN_ID, BASE } from '../testkit/env'
import { assert, assertEq, step, finish } from '../testkit/assert'
import { api, adminCookie } from '../testkit/session'
import { makeCustomer, makeRestaurant } from '../testkit/fixtures'
import { teardown, track } from '../testkit/ledger'

const SUITE = 'api-meta-incoming'
const SECRET = 'metatest'
const PORT = 3998

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')

// ── Stand-in Graph API ───────────────────────────────────────────────────────
const graphCalls: { method: string; path: string; auth: string; body: string }[] = []
function startGraph(): Promise<Server> {
  const files: Record<string, { buf: Buffer; mime: string }> = { [`PNG${RUN_ID}`]: { buf: PNG, mime: 'image/png' }, [`PDF${RUN_ID}`]: { buf: PDF, mime: 'application/pdf' } }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const path = req.url ?? ''
      graphCalls.push({ method: req.method ?? '', path, auth: String(req.headers.authorization ?? ''), body })
      const file = path.match(/^\/file\/(.+)$/)
      if (file && files[file[1]]) {
        res.writeHead(200, { 'Content-Type': files[file[1]].mime }); res.end(files[file[1]].buf); return
      }
      const lookup = path.match(/^\/v[\d.]+\/([A-Za-z0-9_-]+)$/)
      if (req.method === 'GET' && lookup && files[lookup[1]]) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ url: `http://localhost:${PORT}/file/${lookup[1]}`, mime_type: files[lookup[1]].mime })); return
      }
      if (req.method === 'POST' && /\/messages$/.test(path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.stand-in.${graphCalls.length}` }] })); return
      }
      res.writeHead(404); res.end('{}')
    })
  })
  return new Promise(r => server.listen(PORT, () => r(server)))
}

const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body, 'utf8').digest('hex')}`
async function post(payload: unknown, signature?: string | null) {
  const raw = JSON.stringify(payload)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (signature !== null) headers['X-Hub-Signature-256'] = signature ?? sign(raw)
  const res = await fetch(`${BASE}/api/whatsapp/meta`, { method: 'POST', headers, body: raw })
  return res.status
}
const msgPayload = (...messages: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '0' }, messages } }] }] })
const statusPayload = (...statuses: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', statuses } }] }] })
const digits = (phone: string) => phone.replace(/\D/g, '')
let seq = 0
const wamid = () => `wamid.test.${RUN_ID}.${++seq}`
const now = () => String(Math.floor(Date.now() / 1000))

async function repliesTo(phone: string): Promise<{ body: string }[]> {
  const { data } = await sb.from('message_log').select('body, created_at').like('to_number', `%${digits(phone)}%`).order('created_at', { ascending: false })
  return (data ?? []) as { body: string }[]
}
async function fileCount(rid: string): Promise<number> {
  const { count } = await sb.from('restaurant_menu_files').select('id', { count: 'exact', head: true }).eq('restaurant_id', rid)
  return count ?? 0
}

async function main(): Promise<void> {
  const graph = await startGraph()
  const ids: string[] = []
  const phones: string[] = []
  let rid = ''
  try {
    await step('GET verification', async () => {
      const ok = await api(`/api/whatsapp/meta?hub.mode=subscribe&hub.verify_token=metaverify&hub.challenge=12345`)
      assertEq([ok.status, ok.raw], [200, '12345'], 'our token → challenge (test server needs the META_* test variables)')
      const bad = await api(`/api/whatsapp/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345`)
      assertEq(bad.status, 403, 'wrong token → 403')
    })

    const c = await makeCustomer({ name: 'Meta Bot Customer' })
    phones.push(c.phone)

    await step('signature', async () => {
      const before = (await repliesTo(c.phone)).length
      const id1 = wamid(); const id2 = wamid(); ids.push(id1, id2)
      assertEq(await post(msgPayload({ id: id1, from: digits(c.phone), timestamp: now(), type: 'text', text: { body: 'aide' } }), null), 403, 'unsigned → 403')
      assertEq(await post(msgPayload({ id: id2, from: digits(c.phone), timestamp: now(), type: 'text', text: { body: 'aide' } }), 'sha256=00'), 403, 'bad signature → 403')
      assertEq((await repliesTo(c.phone)).length, before, 'nothing handled')
    })

    await step('text → the bot answers, window recorded, marked read', async () => {
      const before = (await repliesTo(c.phone)).length
      const id = wamid(); ids.push(id)
      assertEq(await post(msgPayload({ id, from: digits(c.phone), timestamp: now(), type: 'text', text: { body: 'aide' } })), 200, 'signed → 200')
      const after = await repliesTo(c.phone)
      assert(after.length > before, 'a reply was sent', `${before} → ${after.length}`)
      const { data: w } = await sb.from('whatsapp_contacts').select('last_inbound_at').eq('phone', c.phone).maybeSingle()
      assert(!!w && Date.now() - new Date(w.last_inbound_at as string).getTime() < 5 * 60 * 1000, '24-hour window recorded')
      const read = graphCalls.find(g => g.method === 'POST' && g.body.includes(id) && g.body.includes('"read"'))
      assert(!!read, 'marked read')
      assertEq(read?.auth, 'Bearer metatoken', 'with our token')
    })

    await step('same message id twice → handled once', async () => {
      const id = wamid(); ids.push(id)
      const m = { id, from: digits(c.phone), timestamp: now(), type: 'text', text: { body: 'aide' } }
      await post(msgPayload(m))
      const once = (await repliesTo(c.phone)).length
      assertEq(await post(msgPayload(m)), 200, 'replay → 200 (or Meta retries)')
      assertEq((await repliesTo(c.phone)).length, once, 'no second reply')
    })

    await step('button tap → its id', async () => {
      const before = (await repliesTo(c.phone)).length
      const id = wamid(); ids.push(id)
      await post(msgPayload({ id, from: digits(c.phone), timestamp: now(), type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'aide', title: 'Aide' } } }))
      assert((await repliesTo(c.phone)).length > before, 'answered like the text "aide"')
    })

    await step('photo + "menu", PDF + "carte" → menu files via the media id', async () => {
      const owner = await makeCustomer({ name: 'Meta Bot Owner' })
      phones.push(owner.phone)
      const rest = await makeRestaurant({ ownerId: owner.id, label: 'meta_r', whatsapp: owner.phone })
      rid = rest.id
      const i1 = wamid(); const i2 = wamid(); ids.push(i1, i2)
      await post(msgPayload({ id: i1, from: digits(owner.phone), timestamp: now(), type: 'image', image: { id: `PNG${RUN_ID}`, mime_type: 'image/png', caption: 'menu' } }))
      assertEq(await fileCount(rid), 1, 'photo saved')
      await post(msgPayload({ id: i2, from: digits(owner.phone), timestamp: now(), type: 'document', document: { id: `PDF${RUN_ID}`, mime_type: 'application/pdf', caption: 'carte', filename: 'carte.pdf' } }))
      assertEq(await fileCount(rid), 2, 'PDF saved')
      assert(graphCalls.some(g => g.method === 'GET' && g.path.endsWith(`/PNG${RUN_ID}`) && g.auth === 'Bearer metatoken'), 'media looked up with our token')
    })

    await step('statuses update message_log', async () => {
      const sid = `wamid.out.${RUN_ID}`
      const { data: row, error } = await sb.from('message_log').insert({
        twilio_sid: sid, direction: 'outbound', channel: 'whatsapp', from_number: '+0', to_number: c.phone, body: 'test', status: 'queued',
      }).select('id').single()
      if (error || !row) throw new Error(`insert log: ${error?.message}`)
      track('message_log', row.id as string)
      await post(statusPayload({ id: sid, status: 'delivered', recipient_id: digits(c.phone), timestamp: now() }))
      const { data: d } = await sb.from('message_log').select('status').eq('id', row.id).single()
      assertEq(d?.status, 'delivered', 'delivered')
      await post(statusPayload({ id: sid, status: 'failed', recipient_id: digits(c.phone), timestamp: now(),
        errors: [{ code: 131047, title: 'Re-engagement message', error_data: { details: 'More than 24 hours' } }] }))
      const { data: f } = await sb.from('message_log').select('status, error_code, error_message').eq('id', row.id).single()
      assertEq([f?.status, f?.error_code], ['failed', '131047'], 'failed with Meta\'s code')
      assert(/Re-engagement/.test(String(f?.error_message)), 'error text kept')
    })
    await step('admin message log: provider filter, template shown', async () => {
      const { data: row, error } = await sb.from('message_log').insert({
        twilio_sid: `wamid.log.${RUN_ID}`, direction: 'outbound', channel: 'whatsapp', from_number: '+0', to_number: c.phone,
        body: 'test', status: 'queued', provider: 'meta', template: { name: 'commande_confirmee', params: ['A1B2', 'R'], sent: true },
      } as never).select('id').single()
      if (error || !row) throw new Error(`insert log: ${error?.message}`)
      track('message_log', (row as { id: string }).id)
      const admin = await adminCookie()
      type Rows = { messages?: { id: string; provider?: string; template?: { name?: string } }[] }
      const meta = await api<Rows>(`/api/admin/messages?provider=meta&phone=${encodeURIComponent(c.phone)}&stats=0`, { cookie: admin })
      const mine = meta.body.messages?.find(r => r.id === (row as { id: string }).id)
      assertEq([meta.status, mine?.provider, mine?.template?.name], [200, 'meta', 'commande_confirmee'], 'Meta row listed with its template')
      assert((meta.body.messages ?? []).every(r => r.provider === 'meta'), 'only Meta rows')
      const tw = await api<Rows>(`/api/admin/messages?provider=twilio&phone=${encodeURIComponent(c.phone)}&stats=0`, { cookie: admin })
      assert(!(tw.body.messages ?? []).some(r => r.id === (row as { id: string }).id), 'not under Twilio')
    })
  } catch (e) {
    assert(false, 'suite crashed', (e as Error).stack)
  } finally {
    graph.close()
    if (ids.length) await sb.from('whatsapp_inbound_seen').delete().in('message_id', ids)
    if (phones.length) await sb.from('whatsapp_contacts').delete().in('phone', phones)
    if (rid) {
      const { data } = await sb.storage.from('menu-files').list(rid, { limit: 100 })
      if (data?.length) await sb.storage.from('menu-files').remove(data.map(o => `${rid}/${o.name}`))
    }
    await teardown()
  }
  finish(SUITE)
}

void main()
