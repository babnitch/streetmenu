// Downloads a photo / PDF someone sent to the bot — server-only.
//
// Twilio: MediaUrl0 is an api.twilio.com URL, fetched with our API key.
// Our credentials only ever go to Twilio's media host, never to an address
// someone put in a webhook. The local test server (send guard on) may also
// read our own Storage, so suites can post a media message.

import { testGuardPrefix } from '@/lib/testGuard'

export interface DownloadedMedia { buffer: Buffer; contentType: string }

export async function downloadInboundMedia(mediaUrl: string): Promise<DownloadedMedia | null> {
  return downloadTwilioMedia(mediaUrl)
}

async function downloadTwilioMedia(mediaUrl: string): Promise<DownloadedMedia | null> {
  const sid    = process.env.TWILIO_API_KEY_SID
  const secret = process.env.TWILIO_API_KEY_SECRET
  let host = ''
  try { host = new URL(mediaUrl).hostname } catch { /* not a URL */ }
  const twilioHost = host === 'api.twilio.com' || host.endsWith('.twilio.com')
  const testStorage = isTestStorage(host)
  if (!twilioHost && !testStorage) {
    console.error('[whatsapp] media: refused a non-Twilio media host:', host || '(none)')
    return null
  }
  if (twilioHost && (!sid || !secret)) {
    console.error('[whatsapp] media: TWILIO_API_KEY_SID/SECRET missing')
    return null
  }
  console.log('[whatsapp] Downloading media:', mediaUrl.slice(0, 90))
  return fetchMedia(mediaUrl, twilioHost ? { Authorization: `Basic ${Buffer.from(`${sid}:${secret}`).toString('base64')}` } : {})
}

// Supabase Storage of this project, only while the test send guard is on.
export function isTestStorage(host: string): boolean {
  const supabaseHost = (() => { try { return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').hostname } catch { return '' } })()
  return !!testGuardPrefix() && !!supabaseHost && host === supabaseHost
}

export async function fetchMedia(url: string, headers: Record<string, string>): Promise<DownloadedMedia | null> {
  try {
    const res = await fetch(url, { headers })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.error(`[whatsapp] media: HTTP ${res.status} ${res.statusText}`, body.slice(0, 200))
      return null
    }
    const contentType = res.headers.get('content-type') ?? 'image/jpeg'
    const buffer = Buffer.from(await res.arrayBuffer())
    console.log(`[whatsapp] Downloaded ${buffer.length} bytes (${contentType})`)
    return { buffer, contentType }
  } catch (e) {
    console.error('[whatsapp] media download threw:', (e as Error).message)
    return null
  }
}
