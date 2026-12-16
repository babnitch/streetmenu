// Meta WhatsApp Cloud API webhook, no database (lib/whatsapp/meta.ts):
//   - X-Hub-Signature-256: HMAC-SHA256 of the raw body with the app secret;
//     wrong secret, altered body, missing / malformed header → refused
//   - no app secret: refused in production, allowed elsewhere
//   - payload → messages + statuses (other fields ignored)
//   - each message type → the bot's shape: text, photo / PDF with caption
//     (media id kept), button / list tap, audio (no text)
//   - Meta statuses → our message_log statuses

import { createHmac } from 'crypto'
import {
  metaSignatureValid, missingMetaSecretPolicy, parseMetaWebhook, metaToInbound, metaStatusToLog,
  META_MEDIA_PREFIX,
} from '@/lib/whatsapp/meta'
import { safeSlice } from '@/lib/messageLog'
import { assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-meta-webhook'
const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`

async function main(): Promise<void> {
  await step('signature', async () => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] })
    assertEq(metaSignatureValid('s3cret', body, sign('s3cret', body)), true, 'good signature')
    assertEq(metaSignatureValid('other', body, sign('s3cret', body)), false, 'wrong secret')
    assertEq(metaSignatureValid('s3cret', body + ' ', sign('s3cret', body)), false, 'altered body')
    assertEq(
      [metaSignatureValid('s3cret', body, null), metaSignatureValid('s3cret', body, 'sha1=abc'), metaSignatureValid('s3cret', body, 'sha256=zz'), metaSignatureValid('', body, sign('', body))],
      [false, false, false, false], 'missing / malformed header, empty secret')
  })

  await step('no app secret: production refuses', async () => {
    const saved = process.env.VERCEL_ENV
    const quiet = { error: console.error, warn: console.warn }
    console.error = () => {}; console.warn = () => {}
    try {
      process.env.VERCEL_ENV = 'production'
      assertEq(missingMetaSecretPolicy(), 'refuse', 'production → refuse')
      delete process.env.VERCEL_ENV
      assertEq(missingMetaSecretPolicy(), 'allow', 'local → allow')
    } finally {
      console.error = quiet.error; console.warn = quiet.warn
      if (saved === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = saved
    }
  })

  await step('payload → messages and statuses', async () => {
    const p = { object: 'whatsapp_business_account', entry: [{ changes: [
      { field: 'messages', value: { messages: [{ id: 'wamid.1', from: '237699000111', type: 'text', text: { body: 'aide' } }],
        statuses: [{ id: 'wamid.out', status: 'delivered', recipient_id: '237699000111' }] } },
      { field: 'account_update', value: { messages: [{ id: 'x', from: '1', type: 'text' }] } },
      { field: 'messages', value: { messages: [{ id: '', from: '1', type: 'text' }] } },
    ] }] }
    const r = parseMetaWebhook(p)
    assertEq(r.messages.map(m => m.id), ['wamid.1'], 'one message (other fields / no id ignored)')
    assertEq(r.statuses.map(s => `${s.id}:${s.status}`), ['wamid.out:delivered'], 'one status')
    assertEq(parseMetaWebhook(null), { messages: [], statuses: [] }, 'garbage → nothing')
  })

  await step('message types → the bot\'s shape', async () => {
    assertEq(metaToInbound({ id: 'a', from: '237699000111', type: 'text', text: { body: 'Bonjour' } }),
      { From: 'whatsapp:+237699000111', Body: 'Bonjour', NumMedia: '0' }, 'text')
    assertEq(metaToInbound({ id: 'b', from: '237699000111', type: 'image', image: { id: 'M1', mime_type: 'image/jpeg', caption: 'menu' } }),
      { From: 'whatsapp:+237699000111', Body: 'menu', NumMedia: '1', MediaUrl0: `${META_MEDIA_PREFIX}M1`, MediaContentType0: 'image/jpeg' }, 'photo + caption')
    assertEq(metaToInbound({ id: 'c', from: '237699000111', type: 'document', document: { id: 'D1', mime_type: 'application/pdf' } }).MediaContentType0,
      'application/pdf', 'PDF')
    assertEq(metaToInbound({ id: 'd', from: '237699000111', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'aide', title: 'Aide' } } }).Body,
      'aide', 'button tap → its id')
    assertEq(metaToInbound({ id: 'e', from: '237699000111', type: 'interactive', interactive: { type: 'list_reply', list_reply: { title: 'Douala' } } }).Body,
      'Douala', 'list tap without id → its title')
    assertEq(metaToInbound({ id: 'f', from: '237699000111', type: 'button', button: { text: 'Oui' } }).Body, 'Oui', 'template quick reply')
    assertEq(metaToInbound({ id: 'g', from: '237699000111', type: 'audio' }), { From: 'whatsapp:+237699000111', Body: '', NumMedia: '0' }, 'audio → no text')
  })

  await step('statuses', async () => {
    assertEq(['sent', 'delivered', 'read', 'failed', 'deleted', 'warning'].map(metaStatusToLog),
      ['sent', 'delivered', 'read', 'failed', null, null], 'mapped / ignored')
  })

  await step('message_log body cut never splits an emoji', async () => {
    const text = 'a'.repeat(499) + '🍽️ menu'
    const cut = safeSlice(text, 500)
    assertEq(cut, 'a'.repeat(499), 'half an emoji dropped')
    assertEq(JSON.parse(JSON.stringify(cut)), cut, 'valid JSON')
    assertEq(safeSlice('court', 500), 'court', 'short text kept')
    assertEq(safeSlice('abc🍽️', 5).length, 5, 'whole emoji kept when it fits')
  })

  finish(SUITE)
}

void main()
