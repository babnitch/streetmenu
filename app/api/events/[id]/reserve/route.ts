import { bookingQrLine, bookingQrUrl } from '@/lib/scanLinks'
import { tpl, customerLine } from '@/lib/whatsapp/templates'
import { NextRequest, NextResponse } from 'next/server'
import { requireSideOn } from '@/lib/platformSwitch'
import { requireEventModule } from '@/lib/modulesServer'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { notifyOrganizer } from '@/lib/eventRecipients'
import { getSessionFromRequest } from '@/lib/auth'
import { isEventOrganizer } from '@/lib/eventAuth'
import { writeAudit } from '@/lib/audit'
import { sendWhatsApp, getLangByPhone, pickLang, normalizeLang, type Lang } from '@/lib/whatsapp'
import { isPastEvent, PAST_EVENT_ERROR, EVENT_DATE_COLUMNS, formatEventDates, formatEventWhen, formatEventDay, isMultiDay, resolveBookingDay } from '@/lib/eventDate'
import { tierAvailability, hasActiveTiers, totalMismatch, PICK_TIER_ERROR, PRICE_CHANGED_BOOKING_TEXT, type TicketTier } from '@/lib/tiers'
import { canReserve, normalizeMode, modeFromLegacy } from '@/lib/paymentMode'
import { generateReservationCodes } from '@/lib/reservationCode'
import { reserveEventSeats, type SeatRequestRow } from '@/lib/eventSeats'
import { validateVoucher, consumeVoucherForReservation } from '@/lib/vouchers'
import { samePhone } from '@/lib/phone'
import { formatFCFA } from '@/lib/money'
import { eventCommissionRate, ticketCommission } from '@/lib/commission'

export const dynamic = 'force-dynamic'

// POST /api/events/[id]/reserve
//
// Body — two shapes accepted:
//
//   A) { quantity, customer_name?, customer_phone? }      (legacy / no tiers)
//      Used by single-price events. One reservation row is inserted with
//      tier_* = null.
//
//   B) { items: [{ tier_id, quantity }], customer_name?, customer_phone? }
//      Used by tier-priced events. One reservation row is inserted per
//      requested tier; each row carries a snapshot of tier_id +
//      tier_name + tier_price so the customer/admin history survives
//      later renames or deactivations.
//
//   Both take event_date (YYYY-MM-DD): required for a multi-day event, the
//   event's only day otherwise. Capacity is per day and per tier, checked
//   atomically by reserve_event_seats (lib/eventSeats.ts).
//
// Free + pay-at-door only. payment_enabled=true events route through
// /pay (PawaPay) — that handler mirrors this validation.
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {

  // M6: platform switch — events off → 503 platform_off.
  const platformOff = await requireSideOn('events')
  if (platformOff) return platformOff
  // Booking requires a logged-in customer. The event page itself stays public
  // — only this action is gated, so the client shows a login prompt and comes
  // back via /login?return=/events/<id>. Guest bookings used to be accepted
  // from a name + phone in the body; that path is gone, so a reservation is
  // always attached to a real account (and to its reservation history).
  const session = getSessionFromRequest(req)
  if (!session || session.role !== 'customer') {
    console.log('[events/reserve] rejected — no customer session (role=%s)', session?.role ?? 'anonymous')
    return NextResponse.json({
      error:          'Connectez-vous pour réserver / Log in to reserve',
      login_required: true,
    }, { status: 401 })
  }
  const customerId = session.id

  const body = await req.json().catch(() => ({}))

  const { data: event, error: evErr } = await supabaseAdmin
    .from('events')
    .select(`id, title, ${EVENT_DATE_COLUMNS}, venue, whatsapp, organizer_id, submitted_by, is_active, event_status, ticket_price, max_tickets, tickets_sold, payment_mode, payment_enabled, commission_rate, requires_confirmation, reservations_open`)
    .eq('id', params.id)
    .maybeSingle()

  if (evErr || !event) {
    return NextResponse.json({ error: 'Événement introuvable / Event not found' }, { status: 404 })
  }
  if (!event.is_active) {
    return NextResponse.json({ error: 'Événement non publié / Event not published' }, { status: 403 })
  }
  if (event.event_status && ['cancelled', 'completed'].includes(event.event_status)) {
    return NextResponse.json({ error: 'Événement clôturé / Event closed' }, { status: 409 })
  }
  // M4: booking needs the organiser's Réservations module.
  const resOff = await requireEventModule(event, 'reservations')
  if (resOff) return resOff
  // Past events can never take a new booking, whatever the organizer's other
  // settings say. Mirrors the client-side gate on /events/[id].
  if (isPastEvent(event)) {
    console.log('[events/reserve] rejected — event %s is past (date=%s end_date=%s)', event.id, event.date, event.end_date)
    return NextResponse.json({ error: PAST_EVENT_ERROR }, { status: 409 })
  }
  if (event.reservations_open === false) {
    return NextResponse.json({ error: 'Les réservations sont fermées / Reservations are closed' }, { status: 409 })
  }
  // Reservation is allowed for reservation_only and both. Only payment_only
  // (online payment mandatory) blocks the reserve path — those route via /pay.
  // Free events always collapse to reservation_only, so they pass here.
  const isFreeEvent = !(Number(event.ticket_price ?? 0) > 0)
  if (!canReserve(normalizeMode(event.payment_mode ?? modeFromLegacy(event.payment_enabled))) && !isFreeEvent) {
    return NextResponse.json({
      error: 'Paiement en ligne requis / Online payment required',
    }, { status: 501 })
  }

  // ── Resolve customer identity ────────────────────────────────────────────
  // Always from the session's account row — never from the request body.
  // storedLang is the account's preferred_language, read off the same row so
  // the confirmation below never depends on a phone-shape match.
  const { data: c } = await supabaseAdmin
    .from('customers').select('name, phone, preferred_language').eq('id', customerId).maybeSingle()
  const custName  = c?.name  ?? ''
  const custPhone = c?.phone ?? ''
  const storedLang: Lang | null = c ? normalizeLang(c.preferred_language) : null
  if (!custName || !custPhone) {
    return NextResponse.json({
      error: 'Profil incomplet — ajoutez un nom et un téléphone / Incomplete profile — add a name and phone',
    }, { status: 400 })
  }

  // ── Organizer identity ───────────────────────────────────────────────────
  // Resolved up-front because it gates the self-booking check below and is
  // reused for the organizer ping at the end.
  let organizerPhone: string | null = null
  if (event.organizer_id) {
    const { data: o } = await supabaseAdmin
      .from('customers').select('phone').eq('id', event.organizer_id).maybeSingle()
    organizerPhone = o?.phone ?? null
  }
  if (!organizerPhone && event.whatsapp) organizerPhone = event.whatsapp

  // An organizer must not book their own event — it inflates tickets_sold,
  // eats capacity and produces a reservation they'd have to approve for
  // themselves. Matched by account id first, then by phone, which still
  // catches events that carry no account link at all (only events.whatsapp).
  const selfById    = isEventOrganizer(event, customerId)
  const selfByPhone = samePhone(custPhone, organizerPhone)
  if (selfById || selfByPhone) {
    console.log('[events/reserve] rejected self-booking on event=%s (byId=%s byPhone=%s)', event.id, selfById, selfByPhone)
    return NextResponse.json({
      error: 'Vous ne pouvez pas réserver votre propre événement / You cannot book your own event',
    }, { status: 403 })
  }

  // ── Which day ────────────────────────────────────────────────────────────
  const day = resolveBookingDay(event, body.event_date)
  if (!day) {
    return NextResponse.json({ error: 'Choisissez un jour de l\'événement / Pick a day of the event' }, { status: 400 })
  }

  // ── Items-shaped vs legacy single-quantity ───────────────────────────────
  type Item = { tier_id: string; quantity: number }
  const rawItems = Array.isArray(body.items) ? body.items : null
  const items: Item[] = rawItems
    ? rawItems
        .map((i: { tier_id?: unknown; quantity?: unknown }) => ({
          tier_id:  String(i?.tier_id ?? '').trim(),
          quantity: Number.isFinite(i?.quantity) ? Math.floor(Number(i.quantity)) : 0,
        }))
        .filter((i: Item) => i.tier_id && i.quantity > 0 && i.quantity <= 10)
    : []

  const useTiers = items.length > 0
  const needsApproval = event.requires_confirmation === true
  const initialStatus: 'pending' | 'confirmed' = needsApproval ? 'pending' : 'confirmed'
  const commissionRate = eventCommissionRate(event.commission_rate)

  // Build the row list to insert. The legacy path is fully isomorphic
  // with a one-element item list whose tier_id is null. Capacity is NOT
  // checked here — reserve_event_seats does it for the chosen day.
  type RowToInsert = {
    quantity:   number
    total_price: number
    commission_amount: number
    tier_id:    string | null
    tier_name:  string | null
    tier_price: number | null
  }
  const rowsToInsert: RowToInsert[] = []

  if (useTiers) {
    const { data: tierRows, error: tierErr } = await supabaseAdmin
      .from('event_ticket_tiers')
      .select('*')
      .eq('event_id', event.id)
      .in('id', items.map(i => i.tier_id))
    if (tierErr) {
      return NextResponse.json({ error: tierErr.message }, { status: 500 })
    }
    const byId = new Map(((tierRows ?? []) as TicketTier[]).map(t => [t.id, t]))
    for (const item of items) {
      const tier = byId.get(item.tier_id)
      if (!tier) {
        return NextResponse.json({ error: `Tarif introuvable / Tier not found: ${item.tier_id}` }, { status: 404 })
      }
      const avail = tierAvailability(tier)
      if (avail.kind !== 'active') {
        return NextResponse.json({
          error: `Tarif non disponible / Tier not available: ${tier.name}`,
          tier_id: tier.id,
          state:   avail.kind,
        }, { status: 409 })
      }
      const linePrice = tier.price * item.quantity
      rowsToInsert.push({
        quantity:          item.quantity,
        total_price:       linePrice,
        commission_amount: ticketCommission(linePrice, commissionRate),
        tier_id:           tier.id,
        tier_name:         tier.name,
        tier_price:        tier.price,
      })
    }
  } else {
    // Once tiers exist they set the price; the event's ticket_price may be 0.
    if (await hasActiveTiers(event.id)) {
      return NextResponse.json({ error: PICK_TIER_ERROR, reason: 'tier_required' }, { status: 400 })
    }
    const qty = Number(body.quantity)
    const quantity = Number.isFinite(qty) && qty >= 1 && qty <= 10 ? Math.floor(qty) : 1
    const ticketPrice = Number(event.ticket_price ?? 0) || 0
    const linePrice = ticketPrice * quantity
    rowsToInsert.push({
      quantity,
      total_price:       linePrice,
      commission_amount: ticketCommission(linePrice, commissionRate),
      tier_id:           null,
      tier_name:         null,
      tier_price:        null,
    })
  }

  const totalQuantity = rowsToInsert.reduce((s, r) => s + r.quantity, 0)
  const totalPrice    = rowsToInsert.reduce((s, r) => s + r.total_price, 0)

  // ── Promo code / voucher ───────────────────────────────────────────────────
  // Validated server-side against THIS event (event-scoped or platform-wide
  // vouchers pass; restaurant-scoped codes reject). The discount applies to the
  // whole booking subtotal, then is distributed across rows so each row stores
  // its discounted total_price + its share of the discount, and commission is
  // recomputed off the discounted line. Only meaningful for paid bookings.
  const voucherInput = typeof body.voucher_code === 'string' ? body.voucher_code.trim() : ''
  let appliedVoucher: { id: string; code: string } | null = null
  let discountTotal = 0
  const rowDiscounts  = new Array<number>(rowsToInsert.length).fill(0)
  const rowVoucherCode = new Array<string | null>(rowsToInsert.length).fill(null)
  if (voucherInput && totalPrice > 0) {
    const vres = await validateVoucher(voucherInput, { customerId, eventId: event.id, orderTotal: totalPrice })
    if (!vres.ok) {
      return NextResponse.json({ error: vres.message, voucher_rejected: vres.reason }, { status: 422 })
    }
    appliedVoucher = { id: vres.voucher.id, code: vres.voucher.code }
    discountTotal  = vres.discount
    let remaining = discountTotal
    rowsToInsert.forEach((r, idx) => {
      const isLast = idx === rowsToInsert.length - 1
      const share  = isLast ? remaining : (totalPrice > 0 ? Math.round(discountTotal * r.total_price / totalPrice) : 0)
      remaining -= share
      rowDiscounts[idx]   = share
      rowVoucherCode[idx] = vres.voucher.code
      r.total_price       = Math.max(0, r.total_price - share)
      r.commission_amount = ticketCommission(r.total_price, commissionRate)
    })
  }
  const finalTotal = Math.max(0, totalPrice - discountTotal)
  if (totalMismatch(body.expected_total, finalTotal)) {
    console.warn('[events/reserve] price mismatch event=%s: page=%s server=%d', event.id, body.expected_total, finalTotal)
    return NextResponse.json({ error: PRICE_CHANGED_BOOKING_TEXT, reason: 'price_mismatch', total_price: finalTotal }, { status: 409 })
  }

  // One unique short code per inserted row (customers quote it; organizers
  // check people in by it). Multi-tier bookings insert several rows, each
  // with its own code.
  const codes = await generateReservationCodes(rowsToInsert.length)
  const seatRows: SeatRequestRow[] = rowsToInsert.map((r, idx) => ({
    customer_id:        customerId,
    customer_name:      custName,
    customer_phone:     custPhone,
    quantity:           r.quantity,
    total_price:        r.total_price,
    commission_amount:  r.commission_amount,
    discount_amount:    rowDiscounts[idx],
    voucher_code:       rowVoucherCode[idx],
    payment_status:     'not_required',
    reservation_status: initialStatus,
    reservation_code:   codes[idx],
    tier_id:            r.tier_id,
    tier_name:          r.tier_name,
    tier_price:         r.tier_price,
  }))

  // Atomic per-day capacity check + insert (+ the all-days counters).
  const booked = await reserveEventSeats(event.id, day, seatRows)
  if (!booked.ok) {
    console.log('[events/reserve] refused event=%s day=%s: %s', event.id, day, booked.body.error)
    return NextResponse.json(booked.body, { status: booked.status })
  }
  const inserted = booked.rows
  if (inserted.length === 0) {
    return NextResponse.json({ error: 'Erreur / Error' }, { status: 500 })
  }
  console.log('[reserve] reservation created:', inserted[0].id, 'day', day, 'qty', totalQuantity)

  // Consume the voucher once the reservation is committed. Isolated in its own
  // try/catch so a consumption failure can NEVER block the confirmation ping
  // below — the reservation already exists and must be acknowledged.
  if (appliedVoucher) {
    try {
      await consumeVoucherForReservation(appliedVoucher.id, customerId)
      console.log('[reserve] voucher consumed: %s (-%d FCFA, %d → %d)', appliedVoucher.code, discountTotal, totalPrice, finalTotal)
    } catch (e) {
      console.error('[reserve] voucher error:', (e as Error).message)
    }
  }

  await writeAudit({
    action:          'event_reservation_created',
    targetType:      'event_reservation',
    targetId:        inserted[0].id,
    performedBy:     customerId,
    performedByType: 'customer',
    metadata: {
      event_id:    event.id,
      event_title: event.title,
      quantity:    totalQuantity,
      total_price: finalTotal,
      original_price: totalPrice,
      voucher_code:   appliedVoucher?.code ?? null,
      discount_amount: discountTotal,
      paid:        false,
      reservation_ids: inserted.map(r => r.id),
      tiers:       useTiers ? inserted.map(r => ({ tier_name: r.tier_name, qty: r.quantity })) : null,
    },
  })

  // ── Customer + organizer pings ───────────────────────────────────────────
  // Tier name lines are language-neutral data (name + FCFA); the non-tier
  // fallback is the only piece that needs localising, so build it per lang.
  const tierLinesFor = (lang: 'fr' | 'en') => useTiers
    ? inserted.map(r => `🎟 ${r.tier_name} × ${r.quantity}${r.total_price > 0 ? ` — ${formatFCFA(Number(r.total_price))}` : ''}`)
    : [pickLang(`🎟 ${totalQuantity} place(s)`, `🎟 ${totalQuantity} ticket(s)`, lang)]

  // Primary reservation code (shown prominently). Multi-tier bookings list
  // all their codes; the common single-row case shows just one.
  const primaryCode = inserted[0].reservation_code as string
  const codeLineFor = (lang: 'fr' | 'en') => inserted.length > 1
    ? pickLang(
        `🎟 Codes de réservation: ${inserted.map(r => `#${r.reservation_code}`).join(', ')}`,
        `🎟 Reservation codes: ${inserted.map(r => `#${r.reservation_code}`).join(', ')}`,
        lang,
      )
    : pickLang(`🎟 Code de réservation: *#${primaryCode}*`, `🎟 Reservation code: *#${primaryCode}*`, lang)

  // ── Customer language ────────────────────────────────────────────────────
  // Priority: the locale the customer was actually browsing in when they
  // booked → their account preference → a phone lookup (guests) → FR.
  // Sending the confirmation in the organizer's language (or a hardcoded
  // default) is the bug this ordering closes. When a logged-in customer books
  // from a site locale that disagrees with their stored preference, the stored
  // value is refreshed so every later notification matches too.
  const bodyLocale: Lang | null =
    body.locale === 'en' ? 'en' : body.locale === 'fr' ? 'fr' : null
  const custLang: Lang = bodyLocale ?? storedLang ?? await getLangByPhone(custPhone)
  console.log('[reserve] customer lang=%s (locale=%s stored=%s phone=%s)',
    custLang, bodyLocale ?? '-', storedLang ?? '-', custPhone)
  if (bodyLocale && bodyLocale !== storedLang) {
    await supabaseAdmin
      .from('customers').update({ preferred_language: bodyLocale }).eq('id', customerId)
    console.log('[reserve] synced customer=%s preferred_language → %s', customerId, bodyLocale)
  }
  // Multi-day events: the confirmation names the booked day, not the range.
  const bookedWhen = (lang: Lang) => isMultiDay(event)
    ? formatEventDay(day, lang, 'message') + (event.time ? ` · ${event.time}` : '')
    : formatEventWhen(event, lang, 'message')
  const whenStr = bookedWhen(custLang)
  // Discount line shown to both parties when a voucher applied.
  const discountLineFor = (lang: 'fr' | 'en') => appliedVoucher && discountTotal > 0
    ? pickLang(
        `🎫 Code ${appliedVoucher.code}: -${formatFCFA(discountTotal)}`,
        `🎫 Code ${appliedVoucher.code}: -${formatFCFA(discountTotal)}`,
        lang,
      )
    : ''
  const priceLine = finalTotal > 0
    ? pickLang(
        `\n💰 Paiement sur place: ${formatFCFA(finalTotal)}`,
        `\n💰 Pay at the door: ${formatFCFA(finalTotal)}`,
        custLang,
      )
    : ''
  const customerHeader = needsApproval
    ? pickLang(
        `⏳ *Votre réservation est en attente*\nL'organisateur doit la confirmer.`,
        `⏳ *Your reservation is pending*\nThe organizer needs to confirm it.`,
        custLang,
      )
    : pickLang(`✅ *Réservation confirmée!*`, `✅ *Reservation confirmed!*`, custLang)
  console.log('[reserve] sending WhatsApp to customer:', custPhone)
  await sendWhatsApp(custPhone, [
    customerHeader,
    ``,
    `🎉 ${event.title}`,
    `📅 ${whenStr}`,
    event.venue ? `📍 ${event.venue}` : '',
    ...tierLinesFor(custLang),
    codeLineFor(custLang),
    discountLineFor(custLang),
    priceLine,
    await bookingQrLine(inserted[0].id, primaryCode, custLang),
  ].filter(Boolean).join('\n'), {
    context: 'event_reservation', relatedId: event.id, customerId: customerId ?? null,
    // A pending booking has no template (free text inside the window only).
    ...(needsApproval ? {} : { template: { ...tpl.reservationConfirmee(event.title, whenStr, totalQuantity, primaryCode, await bookingQrUrl(inserted[0].id)), lang: custLang } }),
  })
    .then(r => console.log('[reserve] WhatsApp result:', r?.ok ? 'ok' : `failed (${r?.error ?? r?.status ?? 'unknown'})`))
    .catch(e => console.warn('[reserve] WhatsApp error:', (e as Error).message))

  // Organiser side: account phone + the event's extra notification number.
  const organizerHeader = (orgLang: Lang) => needsApproval
    ? pickLang(
        `📋 *Nouvelle réservation en attente*\nCode #${primaryCode} — répondez "confirmer reservation ${primaryCode}" ou "rejeter reservation ${primaryCode}".`,
        `📋 *New reservation pending*\nCode #${primaryCode} — reply "confirm reservation ${primaryCode}" or "reject reservation ${primaryCode}".`,
        orgLang,
      )
    : pickLang(`🎟 *Nouvelle réservation* — #${primaryCode}`, `🎟 *New reservation* — #${primaryCode}`, orgLang)
  await notifyOrganizer(event, orgLang => [
    organizerHeader(orgLang),
    ``,
    `🎉 ${event.title}`,
    `📅 ${isMultiDay(event) ? formatEventDay(day, orgLang, 'message') : formatEventDates(event, orgLang, 'message')}`,
    `👤 ${custName}`,
    `📱 ${custPhone}`,
    ...tierLinesFor(orgLang),
    codeLineFor(orgLang),
    discountLineFor(orgLang),
    finalTotal > 0 ? `💰 ${formatFCFA(finalTotal)}` : '',
  ].filter(Boolean).join('\n'), {
    context: 'event_reservation', relatedId: event.id,
    templateFor: orgLang => {
      const when = isMultiDay(event) ? formatEventDay(day, orgLang, 'message') : formatEventDates(event, orgLang, 'message')
      const who = customerLine(custName, custPhone)
      return needsApproval
        ? tpl.reservationAConfirmer(primaryCode, event.title, when, who, totalQuantity)
        : tpl.nouvelleReservation(primaryCode, event.title, when, who, totalQuantity,
            finalTotal > 0 ? pickLang(`Paiement sur place : ${formatFCFA(finalTotal)}`, `Pay at the door: ${formatFCFA(finalTotal)}`, orgLang) : pickLang('Gratuit', 'Free', orgLang))
    },
  }, organizerPhone)

  return NextResponse.json({
    ok: true,
    reservation_id:    inserted[0].id,
    reservation_ids:   inserted.map(r => r.id),
    reservation_code:  primaryCode,
    reservation_codes: inserted.map(r => r.reservation_code),
    event_date:        day,
    quantity:          totalQuantity,
    original_price:    totalPrice,
    discount_amount:   discountTotal,
    voucher_code:      appliedVoucher?.code ?? null,
    total_price:       finalTotal,
  })
}
