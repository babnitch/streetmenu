// Submits / checks the Meta WhatsApp templates (lib/whatsapp/templates.ts).
//
//   npx tsx scripts/meta-templates.ts status      # what Meta has, per name/language
//   npx tsx scripts/meta-templates.ts submit      # create the missing ones (fr + en)
//   npx tsx scripts/meta-templates.ts submit nouvelle_commande   # just these
//   npx tsx scripts/meta-templates.ts delete old_name             # all its languages
//
// Reads META_WA_TOKEN and META_WA_WABA_ID from .env.local. Never prints the
// token. submit creates the missing ones and re-submits a REJECTED one with
// the current text (Meta allows editing a rejected template); a pending or
// approved one is left alone.

import { readFileSync } from 'fs'
import { TEMPLATE_DEFS, type TemplateDef } from '@/lib/whatsapp/templates'

function loadEnv(): void {
  try {
    for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  } catch { /* no .env.local */ }
}
loadEnv()

const TOKEN = process.env.META_WA_TOKEN ?? ''
const WABA = process.env.META_WA_WABA_ID || '2233185440953462'   // Kamit limited (holds +44 7533 033508)
const VERSION = process.env.META_GRAPH_VERSION || 'v23.0'
const SITE = 'https://www.tchopndjoka.com'

if (!TOKEN) { console.error('META_WA_TOKEN missing in .env.local'); process.exit(1) }

async function graph(path: string, init: RequestInit = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`https://graph.facebook.com/${VERSION}/${path}`, {
    ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  })
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, unknown> }
}

function components(def: TemplateDef, lang: 'fr' | 'en'): Record<string, unknown>[] {
  if (def.category === 'AUTHENTICATION') {
    return [
      { type: 'BODY', add_security_recommendation: true },
      { type: 'FOOTER', code_expiration_minutes: 10 },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: lang === 'fr' ? 'Copier le code' : 'Copy code' }] },
    ]
  }
  const out: Record<string, unknown>[] = [{
    type: 'BODY', text: def[lang],
    ...(def.examples.length ? { example: { body_text: [def.examples] } } : {}),
  }]
  const b = def.button
  if (b?.kind === 'url') {
    out.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: b[lang], url: `${SITE}/{{1}}`, example: [`${SITE}/${b.example}`] }] })
  } else if (b?.kind === 'static_url') {
    out.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: b[lang], url: b.url }] })
  }
  return out
}

async function existing(): Promise<Map<string, { id: string; status: string; category: string; reason?: string }>> {
  const map = new Map<string, { id: string; status: string; category: string; reason?: string }>()
  let path = `${WABA}/message_templates?fields=id,name,language,status,category,rejected_reason&limit=200`
  for (let i = 0; i < 10 && path; i++) {
    const r = await graph(path)
    if (r.status !== 200) { console.error('list failed:', JSON.stringify(r.json).slice(0, 300)); process.exit(1) }
    for (const t of (r.json.data as { id: string; name: string; language: string; status: string; category: string; rejected_reason?: string }[]) ?? []) {
      map.set(`${t.name}/${t.language}`, { id: t.id, status: t.status, category: t.category, reason: t.rejected_reason })
    }
    const next = (r.json.paging as { next?: string } | undefined)?.next
    path = next ? next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '') : ''
  }
  return map
}

async function main(): Promise<void> {
  const [cmd = 'status', ...only] = process.argv.slice(2)
  const names = Object.keys(TEMPLATE_DEFS).filter(n => !only.length || only.includes(n))
  const have = await existing()

  if (cmd === 'status') {
    for (const n of names) for (const lang of ['fr', 'en'] as const) {
      const t = have.get(`${n}/${lang}`)
      const want = TEMPLATE_DEFS[n].category
      console.log(`${n.padEnd(28)} ${lang}  ${t ? `${t.status}${t.category !== want ? ` (category ${t.category}, asked ${want})` : ''}${t.reason && t.reason !== 'NONE' ? ` — ${t.reason}` : ''}` : 'not submitted'}`)
    }
    return
  }

  if (cmd === 'submit') {
    for (const n of names) for (const lang of ['fr', 'en'] as const) {
      const def = TEMPLATE_DEFS[n]
      const there = have.get(`${n}/${lang}`)
      if (there && there.status === 'REJECTED') {
        const e = await graph(there.id, { method: 'POST', body: JSON.stringify({ category: def.category, components: components(def, lang) }) })
        const err = e.json.error as { error_user_msg?: string; message?: string } | undefined
        console.log(`${n} ${lang}: rejected → edited and re-submitted: ${e.status === 200 ? 'ok' : `REFUSED — ${err?.error_user_msg ?? err?.message ?? ''}`}`)
        continue
      }
      if (there) { console.log(`${n} ${lang}: already there (${there.status})`); continue }
      const r = await graph(`${WABA}/message_templates`, {
        method: 'POST',
        body: JSON.stringify({ name: n, language: lang, category: def.category, components: components(def, lang) }),
      })
      if (r.status === 200) console.log(`${n} ${lang}: submitted → ${r.json.status ?? '?'}${r.json.category && r.json.category !== def.category ? ` (category ${r.json.category})` : ''}`)
      else {
        const e = r.json.error as { message?: string; error_user_msg?: string; error_user_title?: string } | undefined
        console.log(`${n} ${lang}: REFUSED — ${e?.error_user_title ?? ''} ${e?.error_user_msg ?? e?.message ?? JSON.stringify(r.json).slice(0, 200)}`)
      }
    }
    return
  }
  if (cmd === 'delete') {
    if (!only.length) { console.error('delete needs a name'); return }
    for (const n of only) {
      const r = await graph(`${WABA}/message_templates?name=${encodeURIComponent(n)}`, { method: 'DELETE' })
      const err = r.json.error as { error_user_msg?: string; message?: string } | undefined
      console.log(`${n}: ${r.status === 200 ? 'deleted' : `NOT deleted — ${err?.error_user_msg ?? err?.message ?? r.status}`}`)
    }
    return
  }
  console.error('usage: status | submit [names…] | delete names…')
}

void main()
