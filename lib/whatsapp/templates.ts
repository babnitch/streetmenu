// Meta WhatsApp templates — the only messages that reach a number outside
// its 24-hour window (lib/whatsapp.ts). Phase 1: the essentials only;
// everything else is free text inside the window.
//
// TEMPLATE_DEFS is what we submit to Meta (scripts/meta-templates.ts) and
// what unit-wa-templates checks: every name has FR and EN, the same {{n}}
// in both, no body starting or ending with a variable, examples for every
// variable. The builders below are what call sites use: they put the
// parameters in the right order, so a call site can't get it wrong.
//
// Parameters can't hold a line break (lib/whatsapp/providers/meta.ts
// cleans them); lists are joined with ", ".

import { SITE_URL } from '@/lib/siteUrl'
import type { TemplateSpec } from '@/lib/whatsapp/templateTypes'

export type TemplateCategory = 'UTILITY' | 'MARKETING' | 'AUTHENTICATION'

export type TemplateButton =
  | { kind: 'url'; fr: string; en: string; example: string }        // https://www.tchopndjoka.com/{{1}}
  | { kind: 'static_url'; fr: string; en: string; url: string }
  | { kind: 'otp' }

export interface TemplateDef {
  category: TemplateCategory
  fr: string
  en: string
  examples: string[]          // one per {{n}}, in order
  button?: TemplateButton
}

// Authentication templates have Meta's fixed wording; fr/en here are only
// what the message looks like (Meta adds the security line + expiry).
export const LOGIN_CODE_MINUTES = 10

export const TEMPLATE_DEFS: Record<string, TemplateDef> = {
  code_connexion: {
    category: 'AUTHENTICATION',
    fr: '*{{1}}* est votre code de vérification. Pour votre sécurité, ne le partagez pas. Ce code expire dans 10 minutes.',
    en: '*{{1}}* is your verification code. For your security, do not share this code. This code expires in 10 minutes.',
    examples: ['482913'],
    button: { kind: 'otp' },
  },

  // ── Customer: orders ──────────────────────────────────────────────────────
  commande_recue: {
    category: 'UTILITY',
    fr: '📥 Commande #{{1}} reçue chez {{2}} : {{3}}. Total : {{4}}. Le restaurant a été notifié, vous recevrez un message dès qu\'il confirme.',
    en: '📥 Order #{{1}} received at {{2}}: {{3}}. Total: {{4}}. The restaurant has been notified, you will get a message as soon as it confirms.',
    examples: ['A1B2', 'Chez Maman', '2× Ndolé, 1× Miondo', '4 500 FCFA'],
    button: { kind: 'url', fr: 'Voir ma commande', en: 'View my order', example: 'o/abc123' },
  },
  commande_confirmee: {
    category: 'UTILITY',
    fr: '✅ Votre commande #{{1}} chez {{2}} est confirmée. Elle sera bientôt en préparation.',
    en: '✅ Your order #{{1}} at {{2}} is confirmed. It will be prepared shortly.',
    examples: ['A1B2', 'Chez Maman'],
  },
  commande_prete_retrait: {
    category: 'UTILITY',
    fr: '🎉 Votre commande #{{1}} chez {{2}} est prête ! Venez la récupérer au restaurant.',
    en: '🎉 Your order #{{1}} at {{2}} is ready! Come and pick it up at the restaurant.',
    examples: ['A1B2', 'Chez Maman'],
  },
  commande_prete_livraison: {
    category: 'UTILITY',
    fr: '🛵 Votre commande #{{1}} chez {{2}} est prête : le livreur arrive bientôt.',
    en: '🛵 Your order #{{1}} at {{2}} is ready: the rider is on the way.',
    examples: ['A1B2', 'Chez Maman'],
  },
  // No code or number to hand over in any template: Meta classes such a
  // message as a login code. The account page shows the delivery code, and
  // the free text inside the window still carries it.
  commande_en_route: {
    category: 'UTILITY',
    fr: '🛵 Votre commande #{{1}} de {{2}} est en route : le livreur arrive bientôt. Répondez *reçu* quand vous l\'avez bien reçue.',
    en: '🛵 Your order #{{1}} from {{2}} is on its way: the rider will be there soon. Reply *received* once you have it.',
    examples: ['A1B2', 'Chez Maman'],
  },
  commande_annulee: {
    category: 'UTILITY',
    fr: '❌ Votre commande #{{1}} a été annulée par {{2}}. Envoyez "commander" pour passer une nouvelle commande.',
    en: '❌ Your order #{{1}} was cancelled by {{2}}. Send "commander" to place a new order.',
    examples: ['A1B2', 'Chez Maman'],
  },
  paiement_confirme: {
    category: 'UTILITY',
    fr: '✅ Paiement confirmé pour la commande #{{1}} chez {{2}} : {{3}} payés. Le restaurant prépare votre commande.',
    en: '✅ Payment confirmed for order #{{1}} at {{2}}: {{3}} paid. The restaurant is preparing your order.',
    examples: ['A1B2', 'Chez Maman', '4 500 FCFA'],
    button: { kind: 'url', fr: 'Voir ma commande', en: 'View my order', example: 'o/abc123' },
  },
  remboursement_effectue: {
    category: 'UTILITY',
    fr: '💸 Remboursement effectué : {{1}} renvoyés sur votre Mobile Money pour {{2}}. Motif : {{3}}. Merci de votre patience.',
    en: '💸 Refund sent: {{1}} returned to your Mobile Money for {{2}}. Reason: {{3}}. Thank you for your patience.',
    examples: ['4 500 FCFA', 'la commande #A1B2', 'commande annulée par le restaurant'],
  },

  // ── Customer: bookings ────────────────────────────────────────────────────
  reservation_confirmee: {
    category: 'UTILITY',
    fr: '✅ Réservation #{{1}} confirmée pour {{2}} ({{3}}) : {{4}} place(s). Présentez votre billet à l\'entrée.',
    en: '✅ Booking #{{1}} confirmed for {{2}} ({{3}}): {{4}} ticket(s). Show your ticket at the entrance.',
    examples: ['K7Q2', 'Afro Night', 'sam. 20 déc., 21:00', '2'],
    button: { kind: 'url', fr: 'Mon billet', en: 'My ticket', example: 't/abc123' },
  },
  reservation_refusee: {
    category: 'UTILITY',
    fr: '❌ Votre réservation #{{1}} pour {{2}} a été refusée. Motif : {{3}}. Contactez l\'organisateur pour toute question.',
    en: '❌ Your booking #{{1}} for {{2}} was declined. Reason: {{3}}. Contact the organiser with any question.',
    examples: ['K7Q2', 'Afro Night', 'complet'],
  },
  reservation_annulee: {
    category: 'UTILITY',
    fr: '❌ Votre réservation #{{1}} pour {{2}} ({{3}}) a été annulée. Motif : {{4}}. Contactez l\'organisateur pour toute question.',
    en: '❌ Your booking #{{1}} for {{2}} ({{3}}) was cancelled. Reason: {{4}}. Contact the organiser with any question.',
    examples: ['K7Q2', 'Afro Night', 'sam. 20 déc.', 'événement reporté'],
  },

  // ── Restaurants, organisers, riders ───────────────────────────────────────
  // All the order details in one variable (Meta: too many variables).
  commande_resto: {
    category: 'UTILITY',
    fr: '🔔 Nouvelle commande #{{1}} : {{2}}. Total : {{3}}. Répondez "ok {{4}}" pour la confirmer ou "annuler {{5}}" pour l\'annuler. Tous les détails sont dans votre tableau de bord Tchop et Ndjoka.',
    en: '🔔 New order #{{1}}: {{2}}. Total: {{3}}. Reply "ok {{4}}" to confirm it or "cancel {{5}}" to cancel it. All the details are in your Tchop et Ndjoka dashboard.',
    examples: ['A1B2', '2× Ndolé, 1× Miondo · À emporter · Awa, +237 6 99 00 11 22', '4 500 FCFA', 'A1B2', 'A1B2'],
  },
  commande_payee_resto: {
    category: 'UTILITY',
    fr: '🔔 Nouvelle commande PAYÉE #{{1}} : {{2}}. Montant payé : {{3}}. Préparez-la et répondez "ok {{4}}" pour la confirmer. Tous les détails sont dans votre tableau de bord Tchop et Ndjoka.',
    en: '🔔 New PAID order #{{1}}: {{2}}. Amount paid: {{3}}. Prepare it and reply "ok {{4}}" to confirm it. All the details are in your Tchop et Ndjoka dashboard.',
    examples: ['A1B2', '2× Ndolé · Livraison : Akwa, rue 1.234 · Awa, +237 6 99 00 11 22', '5 000 FCFA via MTN MoMo', 'A1B2'],
  },
  nouvelle_reservation: {
    category: 'UTILITY',
    fr: '🎟 Nouvelle réservation #{{1}} pour {{2}} ({{3}}) : {{4}}, {{5}} place(s). {{6}}. Toutes vos réservations sont dans votre espace Pro.',
    en: '🎟 New booking #{{1}} for {{2}} ({{3}}): {{4}}, {{5}} ticket(s). {{6}}. All your bookings are in your Pro space.',
    examples: ['K7Q2', 'Afro Night', 'sam. 20 déc.', 'Awa, +237 6 99 00 11 22', '2', 'Paiement sur place : 10 000 FCFA'],
  },
  reservation_a_confirmer: {
    category: 'UTILITY',
    fr: '📋 Réservation #{{1}} en attente pour {{2}} ({{3}}) : {{4}}, {{5}} place(s). Répondez "confirmer reservation {{6}}" pour l\'accepter ou "rejeter reservation {{7}}" pour la refuser.',
    en: '📋 Booking #{{1}} pending for {{2}} ({{3}}): {{4}}, {{5}} ticket(s). Reply "confirm reservation {{6}}" to accept it or "reject reservation {{7}}" to decline it.',
    examples: ['K7Q2', 'Afro Night', 'sam. 20 déc.', 'Awa, +237 6 99 00 11 22', '2', 'K7Q2', 'K7Q2'],
  },
  restaurant_approuve: {
    category: 'UTILITY',
    fr: '✅ Votre restaurant {{1}} est approuvé sur Tchop et Ndjoka ! Vous recevrez les commandes ici. Envoyez "aide" pour voir les commandes disponibles.',
    en: '✅ Your restaurant {{1}} is approved on Tchop et Ndjoka! You will receive orders here. Send "help" to see the available commands.',
    examples: ['Chez Maman'],
  },
  livraison_assignee: {
    category: 'UTILITY',
    fr: '🛵 Livraison #{{1}} pour {{2}} : {{3}}. Adresse : {{4}}. Client : {{5}}. {{6}}. À la remise, scannez le QR du client.',
    en: '🛵 Delivery #{{1}} for {{2}}: {{3}}. Address: {{4}}. Customer: {{5}}. {{6}}. On hand-over, scan the QR shown by the customer to confirm the delivery.',
    examples: ['A1B2', 'Chez Maman', '2× Ndolé', 'Akwa, rue 1.234 (près de la pharmacie)', 'Awa, +237 6 99 00 11 22', 'À encaisser : 5 000 FCFA'],
    button: { kind: 'static_url', fr: 'Mes livraisons', en: 'My deliveries', url: 'https://www.tchopndjoka.com/livraisons' },
  },

  // ── Admins ────────────────────────────────────────────────────────────────
  admin_probleme: {
    category: 'UTILITY',
    fr: '⚠️ Problème signalé sur la commande #{{1}} : {{2}}. L\'argent reste retenu. À traiter dans Admin → Commandes → Problèmes.',
    en: '⚠️ Problem reported on order #{{1}}: {{2}}. The money stays held. To handle in Admin → Orders → Problems.',
    examples: ['A1B2', 'commande jamais reçue'],
  },
  admin_paiement_alerte: {
    category: 'UTILITY',
    fr: '⚠️ Alerte paiement sur la commande #{{1}} : {{2}}. À vérifier dans Admin → Commandes.',
    en: '⚠️ Payment alert on order #{{1}}: {{2}}. Please check Admin → Orders.',
    examples: ['A1B2', 'remboursement échoué (4 500 FCFA), l\'argent reste retenu'],
  },

  // ── Marketing (opt-in subscribers, with the way out) ──────────────────────
  nouvel_evenement: {
    category: 'MARKETING',
    fr: '🎉 Nouvel événement à {{1}} : {{2}}, {{3}}, {{4}}. Envoyez "desabonner" pour ne plus recevoir ces alertes.',
    en: '🎉 New event in {{1}}: {{2}}, {{3}}, {{4}}. Send "unsubscribe" to stop these alerts.',
    examples: ['Douala', 'Afro Night', 'sam. 20 déc., 21:00', 'Bonapriso, 5 000 FCFA'],
    button: { kind: 'url', fr: 'Voir l\'événement', en: 'See the event', example: 'events/abc123' },
  },
  evenements_semaine: {
    category: 'MARKETING',
    fr: '🎉 Cette semaine à {{1}} : {{2}} événement(s), dont {{3}}. Tout le programme est sur Tchop et Ndjoka. Envoyez "desabonner" pour ne plus recevoir ces alertes.',
    en: '🎉 This week in {{1}}: {{2}} event(s), including {{3}}. The full programme is on Tchop et Ndjoka. Send "unsubscribe" to stop these alerts.',
    examples: ['Douala', '6', 'Afro Night (sam.), Jazz au Boj (dim.)'],
    button: { kind: 'url', fr: 'Voir les événements', en: 'See the events', example: 'events?city=Douala' },
  },
  diffusion: {
    category: 'MARKETING',
    fr: '📢 Message de {{1}} : {{2}} — Envoyez "desabonner" pour ne plus recevoir ces messages.',
    en: '📢 Message from {{1}}: {{2}} — Send "unsubscribe" to stop these messages.',
    examples: ['Chez Maman', 'Ce week-end, le ndolé est à 2 000 FCFA. Venez nombreux !'],
  },
}

export type TemplateName = keyof typeof TEMPLATE_DEFS

// The part of one of our links after "https://www.tchopndjoka.com/", for a
// URL button. A link elsewhere gives the home page.
export function siteSuffix(url: string): string {
  for (const base of [SITE_URL, 'https://www.tchopndjoka.com', 'https://tchopndjoka.com', 'https://streetmenu.vercel.app']) {
    if (url.startsWith(`${base}/`)) return url.slice(base.length + 1)
  }
  return ''
}

const spec = (name: TemplateName, params: (string | number)[], button?: string): TemplateSpec =>
  ({ name, params: params.map(p => String(p)), ...(button !== undefined ? { button } : {}) })

// ── Builders (call sites use these) ─────────────────────────────────────────
export const tpl = {
  codeConnexion: (code: string) => spec('code_connexion', [code], code),
  commandeRecue: (id4: string, restaurant: string, items: string, total: string, url: string) =>
    spec('commande_recue', [id4, restaurant, items, total], siteSuffix(url)),
  commandeConfirmee: (id4: string, restaurant: string) => spec('commande_confirmee', [id4, restaurant]),
  commandePreteRetrait: (id4: string, restaurant: string) => spec('commande_prete_retrait', [id4, restaurant]),
  commandePreteLivraison: (id4: string, restaurant: string) => spec('commande_prete_livraison', [id4, restaurant]),
  commandeEnRoute: (id4: string, restaurant: string) => spec('commande_en_route', [id4, restaurant]),
  commandeAnnulee: (id4: string, restaurant: string) => spec('commande_annulee', [id4, restaurant]),
  paiementConfirme: (id4: string, restaurant: string, total: string, url: string) =>
    spec('paiement_confirme', [id4, restaurant, total], siteSuffix(url)),
  remboursementEffectue: (amount: string, what: string, reason: string) => spec('remboursement_effectue', [amount, what, reason]),
  reservationConfirmee: (title: string, when: string, qty: number | string, code: string, ticketUrl: string) =>
    spec('reservation_confirmee', [code, title, when, qty], siteSuffix(ticketUrl)),
  reservationRefusee: (code: string, title: string, reason: string) => spec('reservation_refusee', [code, title, reason]),
  reservationAnnulee: (code: string, title: string, when: string, reason: string) => spec('reservation_annulee', [code, title, when, reason]),
  commandeResto: (id4: string, items: string, fulfilment: string, total: string, customer: string) =>
    spec('commande_resto', [id4, [items, fulfilment, customer].join(' · '), total, id4, id4]),
  commandePayeeResto: (id4: string, items: string, fulfilment: string, total: string, method: string, customer: string) =>
    spec('commande_payee_resto', [id4, [items, fulfilment, customer].join(' · '), `${total} via ${method}`, id4]),
  nouvelleReservation: (code: string, title: string, when: string, customer: string, qty: number | string, payment: string) =>
    spec('nouvelle_reservation', [code, title, when, customer, qty, payment]),
  reservationAConfirmer: (code: string, title: string, when: string, customer: string, qty: number | string) =>
    spec('reservation_a_confirmer', [code, title, when, customer, qty, code, code]),
  restaurantApprouve: (name: string) => spec('restaurant_approuve', [name]),
  livraisonAssignee: (id4: string, restaurant: string, items: string, address: string, customer: string, cash: string) =>
    spec('livraison_assignee', [id4, restaurant, items, address, customer, cash]),
  adminProbleme: (id4: string, text: string) => spec('admin_probleme', [id4, text]),
  adminPaiementAlerte: (id4: string, text: string) => spec('admin_paiement_alerte', [id4, text]),
  nouvelEvenement: (city: string, title: string, when: string, venuePrice: string, eventId: string) =>
    spec('nouvel_evenement', [city, title, when, venuePrice], `events/${eventId}`),
  evenementsSemaine: (city: string, count: number, highlights: string) =>
    spec('evenements_semaine', [city, count, highlights], `events?city=${encodeURIComponent(city)}`),
  diffusion: (sender: string, message: string) => spec('diffusion', [sender, message]),
}

// "2× Ndolé, 1× Miondo" — an order's items on one line.
export function itemsLine(items: { name: string; quantity: number }[] | null | undefined): string {
  return (items ?? []).map(i => `${i.quantity}× ${i.name}`).join(', ') || '-'
}

// "Awa, +237 6 99 00 11 22"
export function customerLine(name: string | null | undefined, phone: string | null | undefined): string {
  return [name, phone].filter(Boolean).join(', ') || '-'
}
