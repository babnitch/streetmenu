// Sending through Meta (WHATSAPP_PROVIDER=meta) and the 24-hour window,
// against the real database (lib/whatsapp.ts, lib/whatsapp/window.ts).
//
// What it pins:
//   - window open → free text; the message's template is kept in the log
//     (sent: false) in case Meta still says 131047
//   - window closed + a template → the template (name, language, params,
//     URL button); parameters lose their line breaks
//   - window closed, no template → nothing sent, logged
//     "skipped: no template", SMS backup where it exists (paid order)
//   - a bot reply always goes as text
//   - 131047 on a free-text send → its template, once
//   - an immediate refusal (131030) → logged failed + SMS backup
//   - a template missing in English (132001) → the French one
//   - a login code: the log keeps only the template's name + language
//     (never its parameters, never the code), and is never resent
//
// 🔴 SAFETY. Nothing reaches Meta or Twilio: globalThis.fetch answers
// graph.facebook.com and api.twilio.com locally. Every phone is +999.

process.env.WHATSAPP_PROVIDER = 'meta'
process.env.META_WA_TOKEN = 'metatoken'
process.env.META_WA_PHONE_NUMBER_ID = '0'
process.env.TWILIO_SMS_NUMBER = process.env.TWILIO_SMS_NUMBER || '+15005550006'

import { sb } from '../testkit/env'
import { assert, assertEq, step, finish } from '../testkit/assert'
import { makeCustomer, makeRestaurant, makeOrder } from '../testkit/fixtures'
import { teardown, track } from '../testkit/ledger'

const SUITE = 'db-wa-window'

const metaSends: Array<Record<string, unknown>> = []
const smsSends: Array<{ to: string; body: string }> = []
let refuseNext: number | null = null
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (url.includes('graph.facebook.com')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    metaSends.push(body)
    if (refuseNext) {
      const code = refuseNext; refuseNext = null
      return new Response(JSON.stringify({ error: { code, message: 'Recipient phone number not in allowed list' } }), { status: 400 })
    }
    return new Response(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.window.${Date.now()}.${metaSends.length}` }] }), { status: 200 })
  }
  if (url.includes('api.twilio.com')) {
    const params = new URLSearchParams(String(init?.body ?? ''))
    smsSends.push({ to: params.get('To') ?? '', body: params.get('Body') ?? '' })
    return new Response(JSON.stringify({ sid: `SM_W_${smsSends.length}`, status: 'queued' }), { status: 201 })
  }
  if (url.includes('pawapay')) return new Response('blocked by test', { status: 599 })
  return realFetch(input as RequestInfo, init)
}) as typeof fetch

async function lastLog(phone: string) {
  const { data } = await sb.from('message_log').select('*').eq('to_number', phone).eq('channel', 'whatsapp').order('created_at', { ascending: false }).limit(1)
  const row = data?.[0] as Record<string, unknown> | undefined
  if (row?.id) track('message_log', row.id as string)
  return row
}

async function main(): Promise<void> {
  const { sendWhatsApp, NO_TEMPLATE_TEXT } = await import('@/lib/whatsapp')
  const { recordInbound } = await import('@/lib/whatsapp/window')
  const { applyDeliveryStatus } = await import('@/lib/messageStatus')
  const phones: string[] = []
  try {
    const open = await makeCustomer({ suiteNo: 65, name: 'Window Open' })
    const closed = await makeCustomer({ suiteNo: 65, name: 'Window Closed' })
    phones.push(open.phone, closed.phone)
    await recordInbound(open.phone)
    await recordInbound(closed.phone, new Date(Date.now() - 25 * 60 * 60 * 1000))
    const tpl = { name: 'commande_confirmee', params: ['A1B2', 'Chez Test\nAkwa'], lang: 'fr' as const }

    await step('window open → free text, template kept for later', async () => {
      const n = metaSends.length
      const r = await sendWhatsApp(open.phone, '✅ Votre commande #A1B2 a été confirmée!', { context: 'order_status_update', template: tpl })
      assert(r.ok, 'sent', r.error)
      const sent = metaSends[n]
      assertEq([sent?.type, (sent?.text as { body?: string })?.body, sent?.to], ['text', '✅ Votre commande #A1B2 a été confirmée!', open.phone.replace('+', '')], 'text to digits-only number')
      const log = await lastLog(open.phone)
      assertEq([log?.provider, log?.status, (log?.template as { sent?: boolean })?.sent], ['meta', 'queued', false], 'logged: meta, queued, fallback template')
      assert(String(log?.twilio_sid).startsWith('wamid.'), 'Meta message id kept')
    })

    await step('window closed + template → the template', async () => {
      const n = metaSends.length
      const r = await sendWhatsApp(closed.phone, 'texte libre', { context: 'order_status_update', template: { ...tpl, button: 'order/abc' } })
      assert(r.ok, 'sent', r.error)
      const t = metaSends[n]?.template as { name: string; language: { code: string }; components: { type: string; parameters: { text: string }[] }[] }
      assertEq([metaSends[n]?.type, t?.name, t?.language?.code], ['template', 'commande_confirmee', 'fr'], 'template, French')
      assertEq(t.components[0].parameters.map(p => p.text), ['A1B2', 'Chez Test · Akwa'], 'params, line break removed')
      assertEq(t.components[1]?.parameters?.[0]?.text, 'order/abc', 'URL button suffix')
      const log = await lastLog(closed.phone)
      assertEq((log?.template as { sent?: boolean })?.sent, true, 'logged as the template sent')
    })

    await step('window closed, no template → skipped + SMS backup where it exists', async () => {
      const owner = await makeCustomer({ suiteNo: 65, name: 'Window Owner' })
      phones.push(owner.phone)
      const rest = await makeRestaurant({ ownerId: owner.id, label: 'wa_window', whatsapp: owner.phone })
      const order = await makeOrder(rest.id, closed, { extra: { order_type: 'paid_order', payment_status: 'paid' }, total: 3000 })
      const n = metaSends.length; const s = smsSends.length
      const r = await sendWhatsApp(closed.phone, '✅ Paiement confirmé', { context: 'payment_confirmation', relatedId: order.id })
      assertEq([r.ok, r.errorCode], [false, 'no_template'], 'not sent')
      assertEq(metaSends.length, n, 'nothing went to Meta')
      const log = await lastLog(closed.phone)
      assertEq([log?.status, log?.error_code, log?.error_message], ['failed', 'no_template', NO_TEMPLATE_TEXT], 'logged "skipped: no template"')
      assertEq(smsSends.length, s + 1, 'paid order → one SMS')
      const n2 = metaSends.length; const s2 = smsSends.length
      await sendWhatsApp(closed.phone, '👋 Vous avez été retiré', { context: 'team_invitation' })
      assertEq([metaSends.length, smsSends.length], [n2, s2], 'a message with no SMS backup → nothing at all')
    })

    await step('a bot reply always goes as text', async () => {
      const n = metaSends.length
      await sendWhatsApp(closed.phone, 'Réponse du bot', { context: 'bot_reply' })
      assertEq(metaSends[n]?.type, 'text', 'text')
    })

    await step('131047 on free text → its template, once', async () => {
      await sendWhatsApp(open.phone, 'texte', { context: 'order_status_update', template: tpl })
      const log = await lastLog(open.phone)
      const n = metaSends.length
      await applyDeliveryStatus({ providerId: log?.twilio_sid as string, status: 'failed', errorCode: '131047', errorMessage: 'Re-engagement message', tag: '[test]' })
      assertEq([metaSends.length, metaSends[n]?.type, (metaSends[n]?.template as { name?: string })?.name], [n + 1, 'template', 'commande_confirmee'], 'template resent')
      await lastLog(open.phone)   // tracks the resend row
      await sb.from('message_log').update({ status: 'queued' }).eq('id', log?.id as string)
      await applyDeliveryStatus({ providerId: log?.twilio_sid as string, status: 'failed', errorCode: '131047', tag: '[test]' })
      assertEq(metaSends.length, n + 1, 'not a second time')
    })

    await step('immediate refusal → logged failed + SMS backup', async () => {
      const order = await sb.from('orders').select('id').eq('customer_phone', closed.phone).limit(1).single()
      await recordInbound(closed.phone)
      refuseNext = 131030
      const s = smsSends.length
      const r = await sendWhatsApp(closed.phone, '✅ Paiement confirmé', { context: 'payment_confirmation', relatedId: (order.data as { id: string }).id })
      assertEq([r.ok, r.errorCode], [false, '131030'], 'refused')
      const log = await lastLog(closed.phone)
      assertEq([log?.status, log?.error_code], ['failed', '131030'], 'logged')
      assertEq(smsSends.length, s + 1, 'SMS backup')
    })
    await step('template missing in English → the French one', async () => {
      await recordInbound(closed.phone, new Date(Date.now() - 25 * 60 * 60 * 1000))
      refuseNext = 132001
      const n = metaSends.length
      const r = await sendWhatsApp(closed.phone, 'x', { context: 'order_status_update', template: { ...tpl, lang: 'en' } })
      assert(r.ok, 'sent after the retry', r.error)
      const langs = metaSends.slice(n).map(b => (b.template as { language?: { code?: string } })?.language?.code)
      assertEq(langs, ['en', 'fr'], 'English refused, French sent')
      await lastLog(closed.phone)
    })
    await step('login code: template marker only (name + language), never the code', async () => {
      const code = '483920'
      const spec = { name: 'code_connexion', params: [code], button: code, lang: 'fr' as const }
      await recordInbound(closed.phone, new Date(Date.now() - 25 * 60 * 60 * 1000))
      const n = metaSends.length
      const r = await sendWhatsApp(closed.phone, `Votre code : ${code}`, { context: 'verification_code', template: spec })
      assert(r.ok, 'sent', r.error)
      assertEq([metaSends[n]?.type, (metaSends[n]?.template as { name?: string })?.name], ['template', 'code_connexion'], 'went as the template')
      const closedLog = await lastLog(closed.phone)
      assertEq(closedLog?.template, { name: 'code_connexion', lang: 'fr', sent: true, redacted: true }, 'window closed → marker, sent')
      assert(!JSON.stringify(closedLog).includes(code), 'the code is nowhere in the row')

      await recordInbound(open.phone)
      const r2 = await sendWhatsApp(open.phone, `Your code: ${code}`, { context: 'verification_code', template: { ...spec, lang: 'en' } })
      assert(r2.ok, 'sent', r2.error)
      const openLog = await lastLog(open.phone)
      assertEq(openLog?.template, { name: 'code_connexion', lang: 'en', sent: false, redacted: true }, 'window open → free text, marker kept as fallback')
      assert(!JSON.stringify(openLog).includes(code), 'the code is nowhere in the row')
      const m = metaSends.length
      await applyDeliveryStatus({ providerId: openLog?.twilio_sid as string, status: 'failed', errorCode: '131047', tag: '[test]' })
      assertEq(metaSends.length, m, '131047 → no template resend (no code to put in it)')
    })
  } catch (e) {
    assert(false, 'suite crashed', (e as Error).stack)
  } finally {
    if (phones.length) await sb.from('whatsapp_contacts').delete().in('phone', phones)
    await teardown()
  }
  finish(SUITE)
}

void main()
