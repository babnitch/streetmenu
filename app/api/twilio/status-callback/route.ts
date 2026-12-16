// Twilio delivery-status callback.
//
// Twilio POSTs here every time a message we sent changes state:
//   queued → sent → delivered → read      (WhatsApp; 'read' is WhatsApp-only)
//   queued → sent → undelivered           (reachable number, message dropped)
//   queued → failed                       (rejected outright)
//
// We match the row by MessageSid and update it in place (lib/messageStatus.ts). The StatusCallback
// URL is set per-message in lib/whatsapp.ts / lib/sms.ts (see
// statusCallbackUrl in lib/messageLog.ts).
//
// Always answers 200 + empty TwiML: a non-2xx makes Twilio retry, and a
// retry storm over a row we can't find helps nobody. The one exception is a
// failed signature check, which is a 403.

import { missingTwilioTokenPolicy, twilioSignedUrlCandidates, twilioSignatureValid } from '@/lib/twilioWebhookAuth'
import { NextRequest, NextResponse } from 'next/server'
import { type MessageStatus } from '@/lib/messageLog'
import { applyDeliveryStatus } from '@/lib/messageStatus'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const EMPTY_TWIML   = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'
const TWIML_HEADERS = { 'Content-Type': 'text/xml' }

function ok() {
  return new NextResponse(EMPTY_TWIML, { status: 200, headers: TWIML_HEADERS })
}

// Twilio's MessageStatus vocabulary is wider than our column's CHECK
// constraint — 'accepted', 'scheduled', 'sending' and 'receiving' all mean
// "still on its way" for our purposes. Anything we don't recognise is
// dropped rather than written, so an unexpected value can't violate the
// constraint and fail the whole update.
const STATUS_MAP: Record<string, MessageStatus> = {
  accepted:    'queued',
  scheduled:   'queued',
  queued:      'queued',
  sending:     'sent',
  sent:        'sent',
  delivered:   'delivered',
  read:        'read',
  failed:      'failed',
  undelivered: 'undelivered',
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const params  = Object.fromEntries(new URLSearchParams(rawBody))

  // ── Twilio signature validation ────────────────────────────────────────
  // Same scheme as /api/whatsapp/incoming: HMAC-SHA1 over the full URL plus
  // the sorted form fields, keyed by the account auth token. Without it,
  // anyone knowing this URL could mark messages delivered or rewrite costs.
  const authToken = process.env.TWILIO_AUTH_TOKEN
  if (authToken) {
    const sig = req.headers.get('x-twilio-signature') ?? ''
    const urls = twilioSignedUrlCandidates('/api/twilio/status-callback', new URL(req.url).search, process.env.TWILIO_STATUS_CALLBACK_URL)
    try {
      if (!(await twilioSignatureValid(authToken, sig, urls, params))) {
        console.warn('[twilio-status] signature validation FAILED — request rejected.')
        return new NextResponse(EMPTY_TWIML, { status: 403, headers: TWIML_HEADERS })
      }
    } catch (e) {
      console.error('[twilio-status] validateRequest threw:', (e as Error).message)
      return new NextResponse(EMPTY_TWIML, { status: 500, headers: TWIML_HEADERS })
    }
  } else if (missingTwilioTokenPolicy('twilio-status') === 'refuse') {
    return new NextResponse(EMPTY_TWIML, { status: 403, headers: TWIML_HEADERS })
  }

  const sid       = params['MessageSid'] || params['SmsSid'] || ''
  const rawStatus = (params['MessageStatus'] || params['SmsStatus'] || '').toLowerCase()
  const status    = STATUS_MAP[rawStatus]

  if (!sid) {
    console.warn('[twilio-status] callback with no MessageSid — ignoring.')
    return ok()
  }
  if (!status) {
    console.warn(`[twilio-status] unmapped status "${rawStatus}" for ${sid} — ignoring.`)
    return ok()
  }

  // Twilio sends Price as a negative string ("-0.00790") once billing has
  // settled; it's absent on the earlier callbacks for the same message.
  // ErrorMessage is present on some callbacks; the code alone is enough.
  const priceRaw = params['Price']
  const errorCode = params['ErrorCode'] || null
  const to = params['To'] ?? ''
  await applyDeliveryStatus({
    providerId: sid, status, errorCode,
    errorMessage: errorCode ? (params['ErrorMessage'] || `Twilio error ${errorCode}`) : null,
    cost: priceRaw !== undefined && priceRaw !== '' ? Number(priceRaw) : null,
    to, from: params['From'] ?? '',
    // Channel inferred from the `whatsapp:` prefix Twilio echoes back.
    channel: /^whatsapp:/i.test(to) ? 'whatsapp' : 'sms',
    tag: '[twilio-status]',
  })

  return ok()
}

// Twilio only ever POSTs here. A GET is almost always someone checking the
// URL by hand, so answer plainly instead of 405-ing.
export async function GET() {
  return NextResponse.json({ ok: true, endpoint: 'twilio status callback' })
}
