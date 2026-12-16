import { NextRequest, NextResponse } from 'next/server'
import { getRefData } from '@/lib/refDataServer'
import { chooseCity, chooseCategory, recordProposal } from '@/lib/refChoice'
import { requireSideOn } from '@/lib/platformSwitch'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { getSessionFromRequest } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { pickLang } from '@/lib/whatsapp'
import { notifyOrganizer } from '@/lib/eventRecipients'
import { samePhone } from '@/lib/phone'
import { normalizeTypedPhone, detectCountry, getCountryFromCity } from '@/lib/phoneValidation'
import { notifyEventSubscribersIfDue } from '@/lib/subscriptions'
import { normalizeMode, legacyEnabledFromMode } from '@/lib/paymentMode'
import { validateEventRange, eventRangeErrorText, normalizeEndDate } from '@/lib/eventDate'
import { capacityFromTiers } from '@/lib/eventCapacity'
import { EVENT_POSTER_REQUIRED_TEXT, hasPictureUrl } from '@/lib/pictureRequired'

export const dynamic = 'force-dynamic'

// POST /api/events/submit
// Body: full event payload (title, description, date, time, end_date, end_time, venue, city,
// neighborhood, category, price/ticket_price, max_tickets, payment_enabled,
// cover_photo URL (required for a new event, V5), organizer_name, notify_phone?). The WhatsApp contact is the
// account phone; notify_phone is an optional extra number for notifications.
//
// Trust gate: when the submitter's customers.event_auto_approve is TRUE,
// the event lands with is_active=true + auto_approved=true. Otherwise
// is_active=false (admin reviews via /admin/events). Either way, the
// customer's events_submitted_count is bumped on success.
//
// Login required (Option 2 in the spec) — guests fall back to 401, and the
// /events/submit page shunts them to /account.
export async function POST(req: NextRequest) {

  // M6: platform switch — events off → 503 platform_off.
  const platformOff = await requireSideOn('events')
  if (platformOff) return platformOff
  const session = getSessionFromRequest(req)
  if (!session || session.role !== 'customer') {
    return NextResponse.json({ error: 'Connexion requise / Login required' }, { status: 401 })
  }

  const body = await req.json().catch(() => ({}))
  console.log('[events/submit] received from customer=%s: title=%s date=%s city=%s category=%s price=%s',
    session.id, body?.title, body?.date, body?.city, body?.category, body?.ticket_price ?? body?.price)
  if (!body?.title || !body?.date || !(body?.city || body?.city_other) || !(body?.category || body?.category_other)) {
    return NextResponse.json({
      error: 'Champs requis manquants / Missing required fields',
    }, { status: 400 })
  }
  // City / category from the reference data, or "Autre…" (a proposal).
  await getRefData()
  const cityPick = chooseCity(body.city, body.city_other)
  if (!cityPick.ok) return NextResponse.json({ error: cityPick.error, field: 'city' }, { status: 400 })
  const catPick = chooseCategory('event_category', body.category, body.category_other)
  if (!catPick.ok) return NextResponse.json({ error: catPick.error, field: 'category' }, { status: 400 })

  if (!hasPictureUrl(body?.cover_photo)) {
    return NextResponse.json({ error: EVENT_POSTER_REQUIRED_TEXT, field: 'cover_photo' }, { status: 400 })
  }

  // Start/end range. A blank end means a single-day event — same rules as the form.
  const range = {
    date:     String(body.date),
    time:     body.time || null,
    end_date: body.end_date || null,
    end_time: body.end_time || null,
  }
  const rangeError = validateEventRange(range)
  if (rangeError) {
    return NextResponse.json({ error: eventRangeErrorText(rangeError) }, { status: 400 })
  }

  // Trust read — used to decide auto_approved + is_active.
  const { data: submitter } = await supabaseAdmin
    .from('customers')
    .select('id, name, phone, city, organizer_modules, events_submitted_count')
    .eq('id', session.id)
    .maybeSingle()
  if (!submitter) {
    return NextResponse.json({ error: 'Compte introuvable / Account not found' }, { status: 404 })
  }
  // M4: the Auto-approbation module (kept in step with event_auto_approve).
  // A proposed city is not live until an admin accepts or maps it: the
  // event waits for review even for a trusted organiser.
  const autoApprove = ((submitter.organizer_modules as string[] | null) ?? []).includes('auto_approve') && !cityPick.proposed

  // Contact numbers (C3): the event's WhatsApp contact is the organiser's
  // own account phone (verified at login, not typed). An optional extra
  // number also gets the event's notifications — typed any way, normalised
  // with the account's country; NULL when blank or the same as the account.
  let notifyPhone: string | null = null
  const rawExtra = typeof body?.notify_phone === 'string' ? body.notify_phone.trim() : ''
  if (rawExtra) {
    const r = normalizeTypedPhone(rawExtra, detectCountry(submitter.phone) ?? getCountryFromCity(submitter.city))
    if (!r.ok) return NextResponse.json({ error: r.error, field: 'notify_phone' }, { status: 400 })
    notifyPhone = samePhone(r.phone, submitter.phone) ? null : r.phone
  }

  // Price + capacity normalisation. ticket_price 0 (or null) means free.
  // payment_enabled is ignored for free events; coerce to false so the
  // detail page doesn't surface a "Pay" CTA on something that costs nothing.
  const rawTicketPrice = body.ticket_price ?? body.price
  const ticketPrice = rawTicketPrice != null && rawTicketPrice !== ''
    ? Math.max(0, Math.round(Number(rawTicketPrice)))
    : null
  // Capacity is per day. With tiers it is the sum of their max per day
  // (capacityFromTiers); without, the organiser's number.
  const tierMaxes = (Array.isArray(body?.tiers) ? body.tiers : [])
    .filter((t: { name?: unknown }) => String(t?.name ?? '').trim().length > 0)
    .map((t: { max_quantity?: unknown }) => Math.max(0, Math.round(Number(t?.max_quantity ?? 0)) || 0))
  const maxTickets = tierMaxes.length > 0
    ? capacityFromTiers(tierMaxes)
    : body.max_tickets != null && body.max_tickets !== ''
      ? Math.max(0, parseInt(String(body.max_tickets), 10))
      : 0
  // Payment mode — defaults to reservation_only. Free events are forced to
  // reservation_only + WhatsApp payment off (there's nothing to pay for).
  const isPaid = !!(ticketPrice && ticketPrice > 0)
  const paymentMode = isPaid ? normalizeMode(body.payment_mode) : 'reservation_only'
  const whatsappPaymentEnabled = isPaid ? !!body.whatsapp_payment_enabled : false
  const paymentEnabled = legacyEnabledFromMode(paymentMode) // legacy column, kept in sync
  const requiresConfirmation = !!body.requires_confirmation

  const insertRow: Record<string, unknown> = {
    title:           String(body.title).trim(),
    description:     body.description ? String(body.description).trim() : null,
    date:            range.date,
    time:            range.time,
    end_date:        normalizeEndDate(range.date, range.end_date),
    end_time:        range.end_time,
    venue:           body.venue || null,
    city:            cityPick.city,
    neighborhood:    body.neighborhood || null,
    category:        catPick.category,
    price:           ticketPrice,        // legacy display column
    ticket_price:    ticketPrice,
    max_tickets:     maxTickets,
    payment_enabled: paymentEnabled,
    payment_mode:    paymentMode,
    whatsapp_payment_enabled: whatsappPaymentEnabled,
    requires_confirmation: requiresConfirmation,
    cover_photo:     String(body.cover_photo).trim(),
    whatsapp:        submitter.phone,
    notify_phone:    notifyPhone,
    organizer_name:  body.organizer_name || submitter.name,
    organizer_id:    submitter.id,
    is_active:       autoApprove,
    auto_approved:   autoApprove,
    event_status:    'upcoming',
  }

  const { data: event, error: insErr } = await supabaseAdmin
    .from('events').insert(insertRow).select('id, title').single()
  if (insErr || !event) {
    console.error('[events/submit] insert failed:', insErr?.message, insErr?.details, insErr?.hint)
    return NextResponse.json({ error: insErr?.message ?? 'Erreur / Error' }, { status: 500 })
  }
  console.log('[events/submit] insert ok: event_id=%s is_active=%s auto_approved=%s', event.id, autoApprove, autoApprove)
  if (cityPick.proposed) await recordProposal({ kind: 'city', proposed: cityPick.proposed, by: submitter.id, targetType: 'event', targetId: event.id, savedAs: cityPick.city })
  if (catPick.proposed) await recordProposal({ kind: 'event_category', proposed: catPick.proposed, by: submitter.id, targetType: 'event', targetId: event.id, savedAs: catPick.category })

  // Tier inserts — when the submit form sent a non-empty tiers[]
  // payload, create one event_ticket_tiers row per entry. Failures
  // here don't roll back the event itself; the organizer can edit
  // tiers from the dashboard if the bulk insert errored partway.
  const tiersInput = Array.isArray(body?.tiers) ? body.tiers : null
  if (tiersInput && tiersInput.length > 0) {
    const tierRows = tiersInput
      .map((t: { name?: unknown; name_en?: unknown; price?: unknown; max_quantity?: unknown; description?: unknown }, idx: number) => ({
        event_id:     event.id,
        name:         String(t?.name ?? '').trim(),
        name_en:      t?.name_en ? String(t.name_en).trim() : null,
        price:        Math.max(0, Math.round(Number(t?.price ?? 0)) || 0),
        max_quantity: Math.max(0, Math.round(Number(t?.max_quantity ?? 0)) || 0),
        description:  t?.description ? String(t.description).trim() : null,
        sort_order:   idx,
        is_active:    true,
      }))
      .filter((t: { name: string }) => t.name.length > 0)
    if (tierRows.length > 0) {
      const { error: tierErr } = await supabaseAdmin
        .from('event_ticket_tiers').insert(tierRows)
      if (tierErr) {
        console.error('[events/submit] tier insert failed:', tierErr.message)
      }
    }
  }

  // Bump submitter's events_submitted_count. Read-modify-write — fine at
  // this scale. The approval counter is bumped in /admin/events/[id]/approve
  // (or auto-bumped here when autoApprove is true so the gate stays
  // consistent for the submitter's next try).
  await supabaseAdmin
    .from('customers')
    .update({ events_submitted_count: (submitter.events_submitted_count ?? 0) + 1 })
    .eq('id', submitter.id)

  await writeAudit({
    action:          'event_submitted',
    targetType:      'event',
    targetId:        event.id,
    performedBy:     submitter.id,
    performedByType: 'customer',
    metadata: {
      title:        event.title,
      auto_approved: autoApprove,
      ticket_price:  ticketPrice,
      max_tickets:   maxTickets,
    },
  })

  if (autoApprove) {
    await writeAudit({
      action:          'event_auto_approved',
      targetType:      'event',
      targetId:        event.id,
      performedBy:     submitter.id,
      performedByType: 'customer',
      metadata: { reason: 'module auto_approve' },
    })
  }

  // One message per event (decision D): "publié" when it went live at once
  // (verified organiser); otherwise nothing now — the approval message
  // follows. Sent to the account phone + the extra number.
  if (autoApprove) {
    await notifyOrganizer({ id: event.id, organizer_id: submitter.id, whatsapp: submitter.phone, notify_phone: notifyPhone },
      lang => pickLang(
        `✅ *Événement publié!*\n\n🎉 ${event.title}\n\nVisible immédiatement sur Tchop & Ndjoka.`,
        `✅ *Event published!*\n\n🎉 ${event.title}\n\nLive immediately on Tchop & Ndjoka.`,
        lang,
      ), { context: 'event_update', relatedId: event.id }, submitter.phone)
  }

  // Fan-out to subscribers when the event went live immediately (verified
  // publisher). Admin-approval path notifies inside the /approve route.
  if (autoApprove) {
    try {
      const fan = await notifyEventSubscribersIfDue({
        id:           event.id,
        title:        String(insertRow.title),
        date:         String(insertRow.date),
        time:         insertRow.time as string | null,
        end_date:     (insertRow.end_date as string | null | undefined) ?? null,
        end_time:     (insertRow.end_time as string | null | undefined) ?? null,
        venue:        insertRow.venue as string | null,
        city:         String(insertRow.city),
        category:     String(insertRow.category),
        price:        ticketPrice,
        ticket_price: ticketPrice,
      })
      if (fan.recipient_count > 0) {
        await writeAudit({
          action:     'event_notification_sent',
          targetType: 'event',
          targetId:   event.id,
          performedBy:     submitter.id,
          performedByType: 'system',
          metadata:   { recipient_count: fan.recipient_count, ok: fan.ok, failed: fan.failed, via: 'auto_approve' },
        })
      }
    } catch (e) {
      console.error('[events/submit] notifyEventSubscribers failed:', (e as Error).message)
    }
  }

  return NextResponse.json({
    ok:            true,
    event_id:      event.id,
    auto_approved: autoApprove,
  })
}
