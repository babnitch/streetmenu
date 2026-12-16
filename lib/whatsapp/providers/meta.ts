// Meta WhatsApp Cloud API sender — server-only.
//
// POST /{version}/{META_WA_PHONE_NUMBER_ID}/messages with the system user
// token. Free text only reaches a number inside its 24-hour window; outside
// it, an approved template (lib/whatsapp/templates.ts). lib/whatsapp.ts
// decides which (lib/whatsapp/window.ts).
// Delivery statuses come back on the webhook (app/api/whatsapp/meta).

import { graphUrl, metaAuthHeader, metaToken } from '@/lib/whatsapp/meta'
import type { TemplateSpec } from '@/lib/whatsapp/templateTypes'
import type { ProviderSendResult } from './types'

// Meta takes the number as digits only, no "+".
export function metaRecipient(to: string): string {
  return to.replace(/^whatsapp:/i, '').replace(/\D/g, '')
}

// What we log as the sender: the bot's public number when set.
function fromLabel(): string {
  return process.env.NEXT_PUBLIC_WHATSAPP_BOT_NUMBER ?? ''
}

// A template parameter may not hold a line break, a tab or more than four
// spaces in a row, and may not be empty (Meta refuses the whole send).
export function cleanTemplateParam(value: string): string {
  const t = String(value ?? '')
    .replace(/\s*[\r\n]+\s*/g, ' · ')
    .replace(/\t/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
  return (t || '-').slice(0, 1000)
}

export function templatePayload(to: string, spec: TemplateSpec, lang: 'fr' | 'en'): Record<string, unknown> {
  const components: Record<string, unknown>[] = []
  if (spec.params.length) {
    components.push({ type: 'body', parameters: spec.params.map(p => ({ type: 'text', text: cleanTemplateParam(p) })) })
  }
  if (spec.button !== undefined) {
    components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: cleanTemplateParam(spec.button) }] })
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: metaRecipient(to),
    type: 'template',
    template: { name: spec.name, language: { code: lang }, components },
  }
}

export function textPayload(to: string, body: string): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: metaRecipient(to),
    type: 'text',
    text: { body, preview_url: /https?:\/\//.test(body) },
  }
}

async function post(to: string, payload: Record<string, unknown>): Promise<ProviderSendResult> {
  const base = { from: fromLabel(), to: `+${metaRecipient(to)}` }
  const phoneId = process.env.META_WA_PHONE_NUMBER_ID
  if (!phoneId || !metaToken()) {
    const msg = 'META_WA_PHONE_NUMBER_ID / META_WA_TOKEN missing'
    return { ...base, ok: false, httpStatus: 0, errorCode: 'meta_config', errorDetail: msg, rawError: msg }
  }
  try {
    const res = await fetch(graphUrl(`${phoneId}/messages`), {
      method: 'POST',
      headers: { ...metaAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    if (!res.ok) {
      // { error: { message, type, code, error_data: { details }, fbtrace_id } }
      let code: string | null = null
      let detail = text.slice(0, 400)
      try {
        const e = (JSON.parse(text) as { error?: { code?: number; message?: string; error_data?: { details?: string } } }).error
        if (e?.code !== undefined) code = String(e.code)
        detail = [e?.message, e?.error_data?.details].filter(Boolean).join(' — ') || detail
      } catch { /* not JSON */ }
      return { ...base, ok: false, httpStatus: res.status, errorCode: code, errorDetail: detail, rawError: text.slice(0, 400) }
    }
    let id: string | undefined
    let status: string | undefined
    try {
      const j = JSON.parse(text) as { messages?: { id?: string; message_status?: string }[] }
      id = j.messages?.[0]?.id
      status = j.messages?.[0]?.message_status
    } catch { /* no body */ }
    return { ...base, ok: true, httpStatus: res.status, id, providerStatus: status ?? 'accepted' }
  } catch (e) {
    const msg = (e as Error).message
    return { ...base, ok: false, httpStatus: 0, errorDetail: msg, rawError: msg }
  }
}

export function metaSendText(to: string, body: string): Promise<ProviderSendResult> {
  return post(to, textPayload(to, body))
}

export function metaSendTemplate(to: string, spec: TemplateSpec, lang: 'fr' | 'en'): Promise<ProviderSendResult> {
  return post(to, templatePayload(to, spec, lang))
}
