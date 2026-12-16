// Downloads a photo / PDF someone sent to the bot — server-only.
//
// Meta: MediaUrl0 is "meta-media:<media id>" (lib/whatsapp/meta.ts). We ask
// the Graph API for the file's temporary URL (valid ~5 min), then fetch it
// with the token — only from Meta's own media hosts.
//
// Twilio: MediaUrl0 is an api.twilio.com URL, fetched with our API key.
// Our credentials only ever go to Twilio's media host, never to an address
// someone put in a webhook. The local test server (send guard on) may also
// read our own Storage, so suites can post a media message.

import { testGuardPrefix } from '@/lib/testGuard'
import { META_MEDIA_PREFIX, graphBase, graphUrl, metaAuthHeader, metaToken } from '@/lib/whatsapp/meta'

export interface DownloadedMedia { buffer: Buffer; contentType: string }

export async function downloadInboundMedia(mediaUrl: string): Promise<DownloadedMedia | null> {
  if (mediaUrl.startsWith(META_MEDIA_PREFIX)) return downloadMetaMedia(mediaUrl.slice(META_MEDIA_PREFIX.length))
  return downloadTwilioMedia(mediaUrl)
}

// Meta's media hosts. On the local test server, the stand-in Graph host too.
export function isMetaMediaHost(host: string): boolean {
  if (host === 'lookaside.fbsbx.com' || host.endsWith('.fbsbx.com') || host.endsWith('.fbcdn.net') || host === 'graph.facebook.com') return true
  if (testGuardPrefix()) {
    try { return host === new URL(graphBase()).hostname } catch { return false }
  }
  return false
}

async function downloadMetaMedia(mediaId: string): Promise<DownloadedMedia | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(mediaId)) {
    console.error('[whatsapp] media: bad Meta media id')
    return null
  }
  if (!metaToken()) {
    console.error('[whatsapp] media: META_WA_TOKEN missing')
    return null
  }
  let url = ''
  let mime = ''
  try {
    const res = await fetch(graphUrl(mediaId), { headers: metaAuthHeader() })
    if (!res.ok) {
      console.error(`[whatsapp] media: Meta lookup HTTP ${res.status}`, (await res.text().catch(() => '')).slice(0, 200))
      return null
    }
    const j = await res.json() as { url?: string; mime_type?: string }
    url = j.url ?? ''
    mime = j.mime_type ?? ''
  } catch (e) {
    console.error('[whatsapp] media: Meta lookup threw:', (e as Error).message)
    return null
  }
  let host = ''
  try { host = new URL(url).hostname } catch { /* not a URL */ }
  if (!isMetaMediaHost(host)) {
    console.error('[whatsapp] media: refused a non-Meta media host:', host || '(none)')
    return null
  }
  console.log('[whatsapp] Downloading Meta media', mediaId)
  const got = await fetchMedia(url, metaAuthHeader())
  if (got && mime && (!got.contentType || got.contentType === 'application/octet-stream')) got.contentType = mime
  return got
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
