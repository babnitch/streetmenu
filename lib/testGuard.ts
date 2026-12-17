// Test send guard. The local test server runs with TEST_ONLY_PHONE_PREFIX=+999
// (and dummy Twilio credentials): any WhatsApp or SMS to a number outside the
// test range is refused before it reaches Twilio or the message log, so a
// test can never message — or leave a log row about — a real person.
// Vercel Preview deployments set it too, as a comma-separated list
// ("+999,+237…"): the test range plus the tester's own number, so a login code
// can reach the tester and nobody else. That list lives only in Vercel, never
// in the repo. Unset in production: no effect.

export function testGuardPrefix(): string | null {
  const p = process.env.TEST_ONLY_PHONE_PREFIX
  return p && p.trim() ? p.trim() : null
}

/** Every allowed prefix (one, or a comma-separated list). */
export function testGuardPrefixes(): string[] {
  return (testGuardPrefix() ?? '').split(',').map(s => s.replace(/[^\d+]/g, '')).filter(s => s.length > 1)
}

export function blockedByTestGuard(to: string): boolean {
  if (!testGuardPrefix()) return false
  const bare = to.replace(/^whatsapp:/i, '').replace(/[^\d+]/g, '')
  const ok = testGuardPrefixes().some(p => bare.startsWith(p))
  if (!ok) console.error(`[test-guard] BLOCKED a send to a non-test number (${bare.slice(0, 4)}…)`)
  return !ok
}
