// The site's public address — ONE place. Links in WhatsApp / SMS messages,
// the Twilio status-callback URL, internal server-to-server calls.
// NEXT_PUBLIC_BASE_URL (Vercel) overrides it, e.g. for a preview.
//
// OUR_HOSTS: every address that serves this app in production. Webhooks
// (Twilio, PawaPay) and cron jobs may call any of them; the old
// streetmenu.vercel.app keeps answering /api/* for good (next.config.js
// redirects only its pages to the new domain).

export const CANONICAL_SITE_URL = 'https://www.tchopndjoka.com'
export const LEGACY_HOST = 'streetmenu.vercel.app'
export const OUR_HOSTS = ['www.tchopndjoka.com', 'tchopndjoka.com', LEGACY_HOST] as const

export const SITE_URL = (process.env.NEXT_PUBLIC_BASE_URL || CANONICAL_SITE_URL).replace(/\/$/, '')
