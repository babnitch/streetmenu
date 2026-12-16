// Twilio WhatsApp sender — server-only. Plain text through the Messages
// REST API, with a per-message StatusCallback (app/api/twilio/status-callback).

import { statusCallbackUrl } from '@/lib/messageLog'
import type { ProviderSendResult } from './types'

// No default: the Twilio sandbox number is gone (WhatsApp runs on Meta); set
// TWILIO_WHATSAPP_NUMBER only to roll back to Twilio.
export const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_NUMBER ?? ''

export async function twilioSendText(to: string, message: string): Promise<ProviderSendResult> {
  const destination = to.startsWith('whatsapp:') ? to : `whatsapp:${to}`
  const from = TWILIO_WHATSAPP_FROM
  const url = `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`
  const body = new URLSearchParams({ From: from, To: destination, Body: message })
  // Ask Twilio to report delivery progress back to us. Omitted in dev
  // (no public URL) — rows then simply stay 'queued'.
  const callback = statusCallbackUrl()
  if (callback) body.set('StatusCallback', callback)
  const base = { from, to: destination }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${process.env.TWILIO_API_KEY_SID}:${process.env.TWILIO_API_KEY_SECRET}`).toString('base64')}`,
      },
      body: body.toString(),
    })
    const text = await res.text()
    if (!res.ok) {
      // Twilio's error envelope is JSON: { code, message, more_info, status }
      let code: string | null = null
      let detail = text.slice(0, 400)
      try {
        const parsed = JSON.parse(text) as { code?: number; message?: string }
        if (parsed.code !== undefined) code = String(parsed.code)
        if (parsed.message) detail = parsed.message
      } catch { /* not JSON — keep the raw prefix */ }
      return { ...base, ok: false, httpStatus: res.status, errorCode: code, errorDetail: detail, rawError: text.slice(0, 400) }
    }
    try {
      const parsed = JSON.parse(text) as { sid?: string; status?: string }
      return { ...base, ok: true, httpStatus: res.status, id: parsed.sid, providerStatus: parsed.status }
    } catch {
      return { ...base, ok: true, httpStatus: res.status }
    }
  } catch (e) {
    const msg = (e as Error).message
    return { ...base, ok: false, httpStatus: 0, errorDetail: msg, rawError: msg }
  }
}
