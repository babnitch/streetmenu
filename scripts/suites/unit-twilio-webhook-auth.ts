// Twilio webhooks without TWILIO_AUTH_TOKEN: refused in production (the
// signature can't be checked), allowed locally / in dev and on previews.
// The signature is accepted for the URL Twilio called on ANY of our domains
// (old streetmenu.vercel.app, tchopndjoka.com, www) — and only those.

import { missingTwilioTokenPolicy, isProductionDeploy, twilioSignedUrlCandidates, twilioSignatureValid } from '@/lib/twilioWebhookAuth'
import { SITE_URL } from '@/lib/siteUrl'
import twilio from 'twilio'
import { assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-twilio-webhook-auth'

async function main(): Promise<void> {
  const saved = process.env.VERCEL_ENV
  const quiet = { error: console.error, warn: console.warn }
  console.error = () => {}; console.warn = () => {}
  try {
    await step('production refuses, everything else allows', () => {
      process.env.VERCEL_ENV = 'production'
      assertEq(isProductionDeploy(), true, 'production detected')
      assertEq(missingTwilioTokenPolicy('t'), 'refuse', 'production → refuse')
      process.env.VERCEL_ENV = 'preview'
      assertEq(missingTwilioTokenPolicy('t'), 'allow', 'preview → allow')
      delete process.env.VERCEL_ENV
      assertEq(missingTwilioTokenPolicy('t'), 'allow', 'local → allow')
    })
  } finally {
    console.error = quiet.error; console.warn = quiet.warn
    if (saved === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = saved
  }

  await step('signature: any of our domains, never another host', async () => {
    const token = 'test_auth_token_123'
    const params = { From: 'whatsapp:+99900000001', Body: 'aide' }
    const sign = (url: string) => twilio.getExpectedTwilioSignature(token, url, params)
    const urls = twilioSignedUrlCandidates('/api/whatsapp/incoming', '', undefined)
    assertEq(SITE_URL, 'https://www.tchopndjoka.com', 'canonical site address')
    for (const u of ['https://streetmenu.vercel.app/api/whatsapp/incoming', 'https://www.tchopndjoka.com/api/whatsapp/incoming', 'https://tchopndjoka.com/api/whatsapp/incoming']) {
      assertEq(await twilioSignatureValid(token, sign(u), urls, params), true, `signed for ${u} → accepted`)
    }
    assertEq(await twilioSignatureValid(token, sign('https://evil.example/api/whatsapp/incoming'), urls, params), false, 'another host → refused')
    assertEq(await twilioSignatureValid('other_token', sign('https://www.tchopndjoka.com/api/whatsapp/incoming'), urls, params), false, 'wrong token → refused')
    assertEq(await twilioSignatureValid(token, '', urls, params), false, 'no signature → refused')
    assertEq(await twilioSignatureValid(token, sign('https://www.tchopndjoka.com/api/whatsapp/incoming'), urls, { ...params, Body: 'changed' }), false, 'altered body → refused')
    const withEnv = twilioSignedUrlCandidates('/api/x', '', 'https://custom.example/api/x')
    assertEq(withEnv[0], 'https://custom.example/api/x', 'TWILIO_WEBHOOK_URL still accepted first')
  })
  finish(SUITE)
}

void main()
