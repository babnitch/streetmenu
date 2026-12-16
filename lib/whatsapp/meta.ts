// Meta WhatsApp Cloud API — server-only helpers shared by the webhook
// (app/api/whatsapp/meta), the sender (lib/whatsapp/providers/meta.ts) and
// the media download (lib/whatsapp/media.ts).
//
// Env (Vercel):
//   META_WA_TOKEN              system user token (never expires)
//   META_WA_PHONE_NUMBER_ID    the bot number's id (WhatsApp → API Setup)
//   META_WA_WABA_ID            WhatsApp Business Account id (templates)
//   META_APP_SECRET            app secret: X-Hub-Signature-256 on webhooks
//   META_WEBHOOK_VERIFY_TOKEN  our random string for the GET verification
//   META_GRAPH_VERSION         optional, defaults to GRAPH_VERSION below
// META_GRAPH_BASE replaces https://graph.facebook.com on the local test
// server only (test send guard on), so suites can stand in for Meta.

import { createHmac, timingSafeEqual } from 'crypto'
import { testGuardPrefix } from '@/lib/testGuard'
import { isProductionDeploy } from '@/lib/twilioWebhookAuth'
import type { InboundMessage } from '@/lib/whatsapp/inbound'

export const GRAPH_VERSION = 'v23.0'

export function graphBase(): string {
  const override = process.env.META_GRAPH_BASE
  if (override && testGuardPrefix()) return override.replace(/\/$/, '')
  return 'https://graph.facebook.com'
}

export function graphUrl(path: string): string {
  return `${graphBase()}/${process.env.META_GRAPH_VERSION || GRAPH_VERSION}/${path.replace(/^\//, '')}`
}

export function metaToken(): string {
  return process.env.META_WA_TOKEN ?? ''
}

export function metaAuthHeader(): Record<string, string> {
  return { Authorization: `Bearer ${metaToken()}` }
}

// ── Webhook signature ────────────────────────────────────────────────────────
// Meta signs the raw body: X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of
// the body with the app secret>. Compared in constant time.
export function metaSignatureValid(appSecret: string, rawBody: string, header: string | null): boolean {
  if (!appSecret || !header || !header.startsWith('sha256=')) return false
  const given = Buffer.from(header.slice(7), 'hex')
  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest()
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// Without META_APP_SECRET: refused in production, allowed elsewhere (local
// test server, dev) with a warning — same rule as the Twilio routes.
export function missingMetaSecretPolicy(): 'refuse' | 'allow' {
  if (isProductionDeploy()) {
    console.error('[whatsapp-meta] META_APP_SECRET is not set in production — request REFUSED (403). Set it in Vercel.')
    return 'refuse'
  }
  console.warn('[whatsapp-meta] META_APP_SECRET not set — skipping signature check (dev mode).')
  return 'allow'
}

// ── Webhook payload ──────────────────────────────────────────────────────────
// { object: 'whatsapp_business_account', entry: [{ changes: [{ field:
//   'messages', value: { metadata, contacts?, messages?, statuses? } }] }] }

interface MetaMedia { id?: string; mime_type?: string; caption?: string }
export interface MetaMessage {
  id: string
  from: string                 // wa_id: digits, no "+"
  timestamp?: string
  type: string
  text?: { body?: string }
  image?: MetaMedia
  document?: MetaMedia & { filename?: string }
  interactive?: { type?: string; button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string } }
  button?: { text?: string; payload?: string }
}
export interface MetaStatus {
  id: string                   // wamid of the message we sent
  status: string               // sent | delivered | read | failed
  recipient_id?: string
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[]
}

export function parseMetaWebhook(payload: unknown): { messages: MetaMessage[]; statuses: MetaStatus[] } {
  const out = { messages: [] as MetaMessage[], statuses: [] as MetaStatus[] }
  const p = payload as { entry?: { changes?: { field?: string; value?: { messages?: MetaMessage[]; statuses?: MetaStatus[] } }[] }[] }
  for (const e of p?.entry ?? []) {
    for (const c of e?.changes ?? []) {
      if (c?.field && c.field !== 'messages') continue
      for (const m of c?.value?.messages ?? []) if (m?.id && m?.from) out.messages.push(m)
      for (const s of c?.value?.statuses ?? []) if (s?.id && s?.status) out.statuses.push(s)
    }
  }
  return out
}

export const META_MEDIA_PREFIX = 'meta-media:'

// One Meta message → the bot's provider-neutral shape. Photos and PDFs keep
// their caption as the text (the "menu" caption, photo updates); a button or
// list tap counts as its id, else its title (we give ids = the command).
// Audio, location, stickers… arrive with no text: the bot's usual
// "not understood" answer.
export function metaToInbound(m: MetaMessage): InboundMessage {
  const from = `whatsapp:+${m.from.replace(/\D/g, '')}`
  const media = m.type === 'image' ? m.image : m.type === 'document' ? m.document : undefined
  if (media?.id) {
    return {
      From: from, Body: media.caption ?? '', NumMedia: '1',
      MediaUrl0: `${META_MEDIA_PREFIX}${media.id}`,
      MediaContentType0: media.mime_type ?? (m.type === 'image' ? 'image/jpeg' : 'application/octet-stream'),
    }
  }
  let body = ''
  if (m.type === 'text') body = m.text?.body ?? ''
  else if (m.type === 'interactive') {
    const r = m.interactive?.button_reply ?? m.interactive?.list_reply
    body = r?.id || r?.title || ''
  } else if (m.type === 'button') body = m.button?.payload || m.button?.text || ''
  return { From: from, Body: body, NumMedia: '0' }
}

// Meta status → our message_log status. Anything else is ignored.
export function metaStatusToLog(s: string): 'sent' | 'delivered' | 'read' | 'failed' | null {
  return s === 'sent' || s === 'delivered' || s === 'read' || s === 'failed' ? s : null
}

// Shows the person the blue ticks. Best effort.
export async function metaMarkRead(messageId: string): Promise<void> {
  const phoneId = process.env.META_WA_PHONE_NUMBER_ID
  if (!phoneId || !metaToken()) return
  try {
    await fetch(graphUrl(`${phoneId}/messages`), {
      method: 'POST',
      headers: { ...metaAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }),
    })
  } catch { /* best effort */ }
}
