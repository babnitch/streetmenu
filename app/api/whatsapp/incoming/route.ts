// Twilio WhatsApp webhook → the bot (lib/whatsapp/inbound.ts).
//
// Twilio signs every webhook with HMAC-SHA1(url + sorted-form-fields) using
// the account auth token. Without this check anyone with the public webhook
// URL can spoof messages from any phone. Without TWILIO_AUTH_TOKEN the
// signature can't be checked: refused in production (403, error logged),
// allowed locally / in dev with a warning (lib/twilioWebhookAuth.ts).
//
// The Meta Cloud API webhook is app/api/whatsapp/meta.

import { NextRequest, NextResponse } from 'next/server'
import { missingTwilioTokenPolicy, twilioSignedUrlCandidates, twilioSignatureValid } from '@/lib/twilioWebhookAuth'
import { handleInbound } from '@/lib/whatsapp/inbound'

export const dynamic = 'force-dynamic'
// A payment step does a dozen DB round-trips plus a PawaPay call (itself
// capped at 15s) before the reply goes out. Give it room, so the platform
// never cuts the function between "deposit created" and "customer told".
export const maxDuration = 60

const EMPTY_TWIML   = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'
const TWIML_HEADERS = { 'Content-Type': 'text/xml' }

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const params  = Object.fromEntries(new URLSearchParams(rawBody))

  const authToken = process.env.TWILIO_AUTH_TOKEN
  if (authToken) {
    const sig = req.headers.get('x-twilio-signature') ?? ''
    const urls = twilioSignedUrlCandidates('/api/whatsapp/incoming', new URL(req.url).search, process.env.TWILIO_WEBHOOK_URL)
    try {
      const valid = await twilioSignatureValid(authToken, sig, urls, params)
      if (!valid) {
        console.warn('[whatsapp] Twilio signature validation FAILED — request rejected.')
        return new NextResponse(EMPTY_TWIML, { status: 403, headers: TWIML_HEADERS })
      }
    } catch (e) {
      console.error('[whatsapp] Twilio validateRequest threw:', (e as Error).message)
      return new NextResponse(EMPTY_TWIML, { status: 500, headers: TWIML_HEADERS })
    }
  } else if (missingTwilioTokenPolicy('whatsapp') === 'refuse') {
    return new NextResponse(EMPTY_TWIML, { status: 403, headers: TWIML_HEADERS })
  }

  return handleInbound({
    From: params['From'] ?? '',
    Body: params['Body'],
    NumMedia: params['NumMedia'],
    MediaUrl0: params['MediaUrl0'],
    MediaContentType0: params['MediaContentType0'],
  })
}
