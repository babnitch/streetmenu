// Meta WhatsApp templates, no database (lib/whatsapp/templates.ts):
//   - every template has FR and EN with the same {{1}}…{{n}}, numbered in
//     order, one example per variable, body ≤ 1024 characters
//   - no body starts or ends with a variable (Meta refuses those)
//   - every builder gives exactly as many parameters as its body has, and a
//     URL button suffix only when the template has a {{1}} URL button
//   - parameters lose line breaks / tabs / runs of spaces; empty → "-"
//   - the phase-1 list is exactly what was approved

import { TEMPLATE_DEFS, tpl, siteSuffix, itemsLine, customerLine } from '@/lib/whatsapp/templates'
import { cleanTemplateParam, templatePayload } from '@/lib/whatsapp/providers/meta'
import { assert, assertEq, step, finish } from '../testkit/assert'

const SUITE = 'unit-wa-templates'
const vars = (t: string) => Array.from(t.matchAll(/\{\{(\d+)\}\}/g)).map(m => Number(m[1]))

async function main(): Promise<void> {
  await step('the approved list', async () => {
    assertEq(Object.keys(TEMPLATE_DEFS).sort(), [
      'admin_paiement_alerte', 'admin_probleme', 'code_connexion', 'commande_annulee', 'commande_confirmee', 'commande_en_route',
      'commande_payee_resto', 'commande_prete_livraison', 'commande_prete_retrait', 'commande_recue', 'commande_resto', 'diffusion',
      'evenements_semaine', 'livraison_assignee', 'nouvel_evenement', 'nouvelle_reservation', 'paiement_confirme',
      'remboursement_effectue', 'reservation_a_confirmer', 'reservation_annulee', 'reservation_confirmee', 'reservation_refusee', 'restaurant_approuve',
    ], '23 templates (after the Meta fixes)')
    for (const [name, d] of Object.entries(TEMPLATE_DEFS)) {
      if (d.category === 'AUTHENTICATION') continue
      assert(!/\bcodes?\b|numéro de remise|hand-over number/i.test(d.fr + ' ' + d.en), `${name}: no code / number to hand over in a non-login template (Meta reclassifies it)`)
    }
    const cats = Object.entries(TEMPLATE_DEFS).filter(([, d]) => d.category !== 'UTILITY').map(([n, d]) => `${n}:${d.category}`).sort()
    assertEq(cats, ['code_connexion:AUTHENTICATION', 'diffusion:MARKETING', 'evenements_semaine:MARKETING', 'nouvel_evenement:MARKETING'], 'categories')
  })

  await step('every body follows Meta\'s rules', async () => {
    for (const [name, d] of Object.entries(TEMPLATE_DEFS)) {
      for (const lang of ['fr', 'en'] as const) {
        const body = d[lang]
        const v = vars(body)
        const n = Math.max(0, ...v)
        assertEq(Array.from(new Set(v)).sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1), `${name}/${lang}: variables numbered 1…${n}`)
        assert(!/^\s*\{\{\d+\}\}/.test(body) && !/\{\{\d+\}\}\s*$/.test(body), `${name}/${lang}: no variable at start or end`)
        assert(body.length <= 1024, `${name}/${lang}: ≤ 1024 chars`)
        assert(!/\n/.test(body) || d.category !== 'AUTHENTICATION', `${name}/${lang}: one line`)
      }
      assertEq(vars(d.fr).length && Math.max(...vars(d.fr)), vars(d.en).length && Math.max(...vars(d.en)), `${name}: same variables FR / EN`)
      assertEq(d.examples.length, Math.max(0, ...vars(d.fr)), `${name}: one example per variable`)
      assert(d.examples.every(e => e && !/\n/.test(e)), `${name}: examples are one line`)
    }
  })

  await step('builders match their templates', async () => {
    const built = [
      tpl.codeConnexion('123456'),
      tpl.commandeRecue('A1B2', 'R', '1× X', '1 000 FCFA', 'https://www.tchopndjoka.com/scan/o/x'),
      tpl.commandeConfirmee('A1B2', 'R'), tpl.commandePreteRetrait('A1B2', 'R'), tpl.commandePreteLivraison('A1B2', 'R'),
      tpl.commandeEnRoute('A1B2', 'R'), tpl.commandeAnnulee('A1B2', 'R'),
      tpl.paiementConfirme('A1B2', 'R', '1 000 FCFA', 'https://www.tchopndjoka.com/scan/o/x'),
      tpl.remboursementEffectue('1 000 FCFA', 'la commande #A1B2', 'x'),
      tpl.reservationConfirmee('E', 'sam.', 2, 'K7Q2', 'https://www.tchopndjoka.com/scan/r/x'),
      tpl.reservationRefusee('K7Q2', 'E', 'x'), tpl.reservationAnnulee('K7Q2', 'E', 'sam.', 'x'),
      tpl.commandeResto('A1B2', '1× X', 'À emporter', '1 000 FCFA', 'Awa'),
      tpl.commandePayeeResto('A1B2', '1× X', 'À emporter', '1 000 FCFA', 'MTN', 'Awa'),
      tpl.nouvelleReservation('K7Q2', 'E', 'sam.', 'Awa', 2, 'Gratuit'), tpl.reservationAConfirmer('K7Q2', 'E', 'sam.', 'Awa', 2),
      tpl.restaurantApprouve('R'), tpl.livraisonAssignee('A1B2', 'R', '1× X', 'Akwa', 'Awa', 'Déjà payé'),
      tpl.adminProbleme('A1B2', 'x'), tpl.adminPaiementAlerte('A1B2', 'x'),
      tpl.nouvelEvenement('Douala', 'E', 'sam.', 'Akwa', 'id1'), tpl.evenementsSemaine('Douala', 3, 'E'), tpl.diffusion('R', 'x'),
    ]
    assertEq(built.map(b => b.name).sort(), Object.keys(TEMPLATE_DEFS).sort(), 'one builder per template')
    for (const b of built) {
      const d = TEMPLATE_DEFS[b.name]
      assertEq(b.params.length, Math.max(0, ...vars(d.fr)), `${b.name}: parameter count`)
      const wantsButton = d.button?.kind === 'url' || d.button?.kind === 'otp'
      assertEq(b.button !== undefined, wantsButton, `${b.name}: button parameter only when the button has one`)
    }
    assertEq(tpl.commandeResto('A1B2', 'x', 'y', 'z', 'w').params, ['A1B2', 'x · y · w', 'z', 'A1B2', 'A1B2'], 'details merged, order number repeated in the replies')
    assertEq(tpl.reservationConfirmee('E', 'sam.', 2, 'K7Q2', 'https://www.tchopndjoka.com/x').params, ['K7Q2', 'E', 'sam.', '2'], 'booking number first')
  })

  await step('helpers', async () => {
    assertEq(siteSuffix('https://www.tchopndjoka.com/scan/o/abc'), 'scan/o/abc', 'site link → suffix')
    assertEq(siteSuffix('https://evil.com/x'), '', 'another site → home')
    assertEq(itemsLine([{ name: 'Ndolé', quantity: 2 }, { name: 'Miondo', quantity: 1 }]), '2× Ndolé, 1× Miondo', 'items on one line')
    assertEq([customerLine('Awa', '+2376'), customerLine(null, null)], ['Awa, +2376', '-'], 'customer line')
    assertEq(cleanTemplateParam('a\n\nb\tc     d'), 'a · b c d', 'no line break / tab / spaces run')
    assertEq(cleanTemplateParam('  '), '-', 'empty → "-"')
    const p = templatePayload('whatsapp:+237699000111', tpl.codeConnexion('123456'), 'fr') as { to: string; template: { language: { code: string }; components: { type: string; sub_type?: string }[] } }
    assertEq([p.to, p.template.language.code, p.template.components.map(c => c.sub_type ?? c.type).join(',')], ['237699000111', 'fr', 'body,url'], 'login code payload: body + copy-code button')
  })

  finish(SUITE)
}

void main()
