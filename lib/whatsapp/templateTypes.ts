// A Meta WhatsApp template send: the approved template's name and its
// parameters in order ({{1}}, {{2}}…), plus the dynamic part of its URL
// button when it has one. Language is the recipient's (fr / en).
// Kept apart from lib/whatsapp/templates.ts so lib/messageLog can import
// the type without a cycle.

export interface TemplateSpec {
  name: string
  params: string[]
  button?: string       // URL button suffix ({{1}} of the button URL)
}
