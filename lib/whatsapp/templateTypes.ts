// A Meta WhatsApp template send: the approved template's name and its
// parameters in order ({{1}}, {{2}}…), plus the dynamic part of its URL
// button when it has one. Language is the recipient's (fr / en).
// Kept apart from lib/whatsapp/templates.ts so lib/messageLog can import
// the type without a cycle.

export interface TemplateSpec {
  name: string
  params: string[]
  button?: string       // URL button suffix ({{1}} of the button URL)
  lang?: 'fr' | 'en'    // the recipient's language (else looked up by phone)
}

// What message_log.template keeps: the spec, and whether it was the message
// actually sent (true) or the fallback for a free-text send (false) that
// Meta may still refuse with 131047 (window closed) — then resent once.
export interface LoggedTemplate extends TemplateSpec {
  sent: boolean
  resent?: boolean
}

// What message_log.template keeps for a login code: only which template and
// language, never its parameters (they hold the code). Can't be resent.
export interface TemplateMarker {
  name: string
  lang?: 'fr' | 'en'
  sent: boolean
  redacted: true
}

export function templateMarker(t: LoggedTemplate): TemplateMarker {
  return { name: t.name, ...(t.lang ? { lang: t.lang } : {}), sent: t.sent, redacted: true }
}
