// Meta WhatsApp Cloud API webhook → the bot (lib/whatsapp/inbound.ts).
//
// GET  — Meta's one-time check when the callback URL is saved: echo
//        hub.challenge when hub.verify_token is ours.
// POST — messages and delivery statuses, signed with X-Hub-Signature-256
//        (HMAC-SHA256 of the raw body with the app secret). A bad signature
//        is a 403; everything else answers 200, or Meta retries for days.
//        Each message id is handled once (whatsapp_inbound_seen).
//
// The Twilio webhook is app/api/whatsapp/incoming (kept for rollback).

import { NextRequest, NextResponse } from 'next/server'
import { handleInbound } from '@/lib/whatsapp/inbound'
import {
  metaSignatureValid, missingMetaSecretPolicy, parseMetaWebhook, metaToInbound,
  metaStatusToLog, metaMarkRead,
} from '@/lib/whatsapp/meta'
import { recordInbound, firstTimeSeen } from '@/lib/whatsapp/window'
import { applyDeliveryStatus } from '@/lib/messageStatus'

export const dynamic = 'force-dynamic'
// Same room as the Twilio route: a payment step can take a while.
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams
  const expected = process.env.META_WEBHOOK_VERIFY_TOKEN
  if (q.get('hub.mode') === 'subscribe' && expected && q.get('hub.verify_token') === expected) {
    return new NextResponse(q.get('hub.challenge') ?? '', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }
  return new NextResponse('forbidden', { status: 403 })
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()

  const secret = process.env.META_APP_SECRET
  if (secret) {
    if (!metaSignatureValid(secret, rawBody, req.headers.get('x-hub-signature-256'))) {
      console.warn('[whatsapp-meta] signature check FAILED — request rejected.')
      return new NextResponse('forbidden', { status: 403 })
    }
  } else if (missingMetaSecretPolicy() === 'refuse') {
    return new NextResponse('forbidden', { status: 403 })
  }

  let payload: unknown
  try { payload = JSON.parse(rawBody) } catch {
    return NextResponse.json({ ok: true, ignored: 'not json' })
  }
  const { messages, statuses } = parseMetaWebhook(payload)

  for (const s of statuses) {
    const status = metaStatusToLog(s.status)
    if (!status) continue
    const err = s.errors?.[0]
    await applyDeliveryStatus({
      providerId: s.id, status,
      errorCode: err?.code !== undefined ? String(err.code) : null,
      errorMessage: err ? [err.title, err.error_data?.details].filter(Boolean).join(' — ') || err.message || null : null,
      to: s.recipient_id ? `+${s.recipient_id}` : undefined,
      channel: 'whatsapp', tag: '[meta-status]',
    })
  }

  for (const m of messages) {
    if (!(await firstTimeSeen(m.id))) {
      console.log(`[whatsapp-meta] duplicate ${m.id} — ignored`)
      continue
    }
    const at = m.timestamp && /^\d+$/.test(m.timestamp) ? new Date(Number(m.timestamp) * 1000) : new Date()
    await recordInbound(`+${m.from}`, at)
    try {
      await handleInbound(metaToInbound(m))
    } catch (e) {
      // Never a non-200 for our own error: Meta would replay the message.
      console.error(`[whatsapp-meta] handler threw for ${m.id}:`, (e as Error).message)
    }
    await metaMarkRead(m.id)
  }

  return NextResponse.json({ ok: true })
}
