// No PawaPay token (Vercel Preview, on purpose): payments are off.
//   - pawapayConfigured() is false; createDeposit / createPayout fail at once
//     with the clear bilingual message, before any network request
//   - the WhatsApp flow reads that failure as definitive (seats released,
//     not left waiting for a callback that will never come)
// The token is cleared BEFORE lib/pawapay is loaded (it reads it at import).

process.env.PAWAPAY_API_TOKEN = ''

import { assert, assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-payments-off'

async function main(): Promise<void> {
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (...a: Parameters<typeof fetch>) => { calls++; return realFetch(...a) }) as typeof fetch
  try {
    const { pawapayConfigured, PAYMENTS_UNAVAILABLE, createDeposit, createPayout } = await import('@/lib/pawapay')
    const { depositFailure } = await import('@/lib/whatsapp/ordering')

    await step('no token → payments off, clear message, no network', async () => {
      assertEq(pawapayConfigured(), false, 'not configured')
      let msg = ''
      try { await createDeposit({ amount: 1000, currency: 'XAF', phoneNumber: '+237670000000', orderId: '00000000-0000-0000-0000-000000000000' }) }
      catch (e) { msg = (e as Error).message }
      assertEq(msg, PAYMENTS_UNAVAILABLE, 'deposit refused with the message')
      assert(/indisponible/.test(msg) && /unavailable/.test(msg), 'FR + EN')
      let pmsg = ''
      try { await createPayout({ amount: 1000, currency: 'XAF', phoneNumber: '+237670000000', description: 'test' }) }
      catch (e) { pmsg = (e as Error).message }
      assertEq(pmsg, PAYMENTS_UNAVAILABLE, 'payout refused too')
      assertEq(calls, 0, 'nothing sent to PawaPay')
      assertEq(depositFailure(new Error(msg)).definitive, true, 'treated as a definitive refusal')
    })
  } catch (e) {
    assert(false, 'suite crashed', (e as Error).stack)
  } finally {
    globalThis.fetch = realFetch
  }
  finish(SUITE)
}

void main()
