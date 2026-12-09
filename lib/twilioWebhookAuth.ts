import { SITE_URL, OUR_HOSTS } from '@/lib/siteUrl'

// Twilio webhooks without TWILIO_AUTH_TOKEN (no way to check the
// X-Twilio-Signature): refused in production — a missing variable must
// never open the webhook to forged requests — and allowed elsewhere (the
// local test server and dev), with a warning, as before.

export function isProductionDeploy(): boolean {
  return process.env.VERCEL_ENV === 'production'
}

// What to do when the token is missing: 'refuse' in production (an error is
// logged), 'allow' elsewhere (a warning is logged).
export function missingTwilioTokenPolicy(route: string): 'refuse' | 'allow' {
  if (isProductionDeploy()) {
    console.error(`[${route}] TWILIO_AUTH_TOKEN is not set in production — request REFUSED (403). Set it in Vercel.`)
    return 'refuse'
  }
  console.warn(`[${route}] TWILIO_AUTH_TOKEN not set — skipping signature validation (dev mode).`)
  return 'allow'
}

// ── Which URL Twilio signed ──────────────────────────────────────────────────
// Twilio signs HMAC-SHA1(url + sorted form fields) with the URL it called.
// That URL depends on where the webhook is set in Twilio (old
// streetmenu.vercel.app, the new domain, or a redirect it followed), so the
// signature is checked against each of OUR addresses (lib/siteUrl.ts) — never
// an arbitrary host from the request. The auth token stays the secret.
export function twilioSignedUrlCandidates(path: string, search: string, explicit?: string | null): string[] {
  const urls = [
    explicit ?? '',
    `${SITE_URL}${path}${search}`,
    ...OUR_HOSTS.map(h => `https://${h}${path}${search}`),
  ].filter(Boolean)
  return Array.from(new Set(urls))
}

export async function twilioSignatureValid(authToken: string, signature: string, urls: string[], params: Record<string, string>): Promise<boolean> {
  if (!signature) return false
  const twilio = (await import('twilio')).default
  return urls.some(u => twilio.validateRequest(authToken, signature, u, params))
}
