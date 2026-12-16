// The WhatsApp 24-hour window — server-only.
//
// Meta lets a business send free text to a number only within 24 hours of
// that number's last message to us; outside it, only an approved template
// goes through. whatsapp_contacts (supabase-whatsapp-meta.sql) keeps when
// each number last wrote. Every failure here is swallowed: a missing table
// means "window unknown → closed", which only makes us use a template.

import { supabaseAdmin } from '@/lib/supabaseAdmin'

export const WINDOW_MS = 24 * 60 * 60 * 1000
// A little margin: a message sent at 23h59 could land after the window shut.
const SAFETY_MS = 10 * 60 * 1000

function bare(phone: string): string {
  return phone.replace(/^whatsapp:/i, '').replace(/[^\d+]/g, '')
}

export async function recordInbound(phone: string, at: Date = new Date()): Promise<void> {
  const p = bare(phone)
  if (!p) return
  try {
    const { error } = await supabaseAdmin.from('whatsapp_contacts')
      .upsert({ phone: p, last_inbound_at: at.toISOString() }, { onConflict: 'phone' })
    if (error) console.error('[wa-window] record failed:', error.message)
  } catch (e) {
    console.error('[wa-window] record threw:', (e as Error).message)
  }
}

export async function windowOpen(phone: string, now: number = Date.now()): Promise<boolean> {
  const p = bare(phone)
  if (!p) return false
  try {
    const { data } = await supabaseAdmin.from('whatsapp_contacts').select('last_inbound_at').eq('phone', p).maybeSingle()
    if (!data?.last_inbound_at) return false
    return now - new Date(data.last_inbound_at as string).getTime() < WINDOW_MS - SAFETY_MS
  } catch {
    return false
  }
}

// Meta retries a webhook until it gets a 200, for days: each message id is
// handled once. true = first time seen (handle it). A missing table lets it
// through (better a rare double reply than a dropped message).
export async function firstTimeSeen(messageId: string): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin.from('whatsapp_inbound_seen').insert({ message_id: messageId })
    if (!error) return true
    if (error.code === '23505') return false
    console.error('[wa-window] seen insert failed:', error.message)
    return true
  } catch {
    return true
  }
}

// Temporary data: ids older than 7 days are dropped (run from the cron).
export async function pruneInboundSeen(): Promise<void> {
  try {
    await supabaseAdmin.from('whatsapp_inbound_seen').delete()
      .lt('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())
  } catch { /* best effort */ }
}
