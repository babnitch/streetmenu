import { tpl } from '@/lib/whatsapp/templates'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { getSessionFromRequest } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { sendWhatsApp, getLangByPhone, pickLang, type Lang } from '@/lib/whatsapp'
import { uniquePhones } from '@/lib/phone'
import { validateModules, toggleModule } from '@/lib/modules'
import { managedWithoutContact } from '@/lib/managedRestaurant'
import { setRestaurantModules } from '@/lib/modulesServer'

export const dynamic = 'force-dynamic'

function buildWelcomeMessage(restaurantName: string, lang: Lang): string {
  return pickLang(
    [
      `✅ Votre restaurant *${restaurantName}* a été approuvé sur Tchop & Ndjoka! 🎉`,
      ``,
      `Vous recevrez désormais les notifications de commandes ici.`,
      ``,
      `Envoyez "aide" pour voir les commandes disponibles.`,
    ].join('\n'),
    [
      `✅ Your restaurant *${restaurantName}* has been approved on Tchop & Ndjoka! 🎉`,
      ``,
      `You'll now receive order notifications here.`,
      ``,
      `Send "help" for available commands.`,
    ].join('\n'),
    lang,
  )
}

// Owner phones from both restaurants.whatsapp (direct) and active owner rows
// in restaurant_team. Deduped. Keeps this approval route self-contained rather
// than importing the ordering module's broader fan-out helper (which includes
// managers and is scoped to a different use case).
async function ownerRecipients(restaurantId: string, directWhatsapp: string | null): Promise<string[]> {
  const phones: Array<string | null | undefined> = [directWhatsapp]

  // Name the FK — restaurant_team has two into customers (customer_id,
  // added_by) and a bare embed fails with PGRST201. A failure here must not
  // block the approval: we keep whatever phones the caller already seeded.
  const { data: team, error } = await supabaseAdmin
    .from('restaurant_team')
    .select('customers!restaurant_team_customer_id_fkey(phone)')
    .eq('restaurant_id', restaurantId)
    .eq('role', 'owner')
    .eq('status', 'active')

  if (error) {
    console.error('[restaurants/[id]/approve] owner-phone lookup failed:', error.code, error.message)
  }

  for (const m of team ?? []) {
    const c = m.customers as unknown as { phone: string } | null
    phones.push(c?.phone)
  }
  // Same person stored as "237…" and "+237…" → one welcome, not two.
  return uniquePhones(phones)
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const session = getSessionFromRequest(req)
  if (!session || !['super_admin', 'admin'].includes(session.role)) {
    return NextResponse.json({ error: 'Non autorisé / Unauthorized' }, { status: 401 })
  }

  // Read current state so we can (a) skip welcome if already active,
  // (b) use the saved name in the welcome message, (c) include whatsapp
  // in the recipient set without a second query.
  const { data: before, error: readErr } = await supabaseAdmin
    .from('restaurants')
    .select('id, name, status, whatsapp, managed_by_platform')
    .eq('id', params.id)
    .maybeSingle()

  if (readErr || !before) {
    return NextResponse.json({ error: readErr?.message ?? 'Restaurant introuvable / Restaurant not found' }, { status: 404 })
  }

  const wasAlreadyActive = before.status === 'active'

  // Approve + activate in one step (M1): the approval screen sends the
  // modules it shows (Commandes pre-ticked). Checked before anything changes.
  const body = await req.json().catch(() => ({}))
  if (body?.modules !== undefined) {
    const v = validateModules('restaurant', body.modules)
    if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 })
    // N3: a managed restaurant with no order contact is approved as a
    // Vitrine (Commandes comes later, once it has one).
    const modules = await managedWithoutContact(params.id) ? toggleModule('restaurant', v.modules, 'orders', false) : v.modules
    const set = await setRestaurantModules(params.id, modules, { id: session.id, type: session.role }, 'approval')
    if (!set.ok) return NextResponse.json({ error: set.error }, { status: set.status })
  }

  const { error } = await supabaseAdmin
    .from('restaurants')
    .update({ status: 'active', is_active: true })
    .eq('id', params.id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  await writeAudit({
    action: 'restaurant_approved',
    targetType: 'restaurant',
    targetId: params.id,
    performedBy: session.id,
    performedByType: session.role,
    previousData: { status: before.status },
  })

  // Welcome message on a genuine transition only. If the admin re-approves
  // an already-active restaurant, no message is sent (prevents spam on
  // accidental double-clicks). The route still returns ok — the UPDATE is
  // idempotent.
  if (!wasAlreadyActive) {
    // N3: a managed restaurant's WhatsApp is its public contact, not an owner.
    const recipients = await ownerRecipients(params.id, before.managed_by_platform ? null : (before.whatsapp ?? null))
    console.log(`[approve] restaurant=${params.id} previousStatus=${before.status} recipients=${JSON.stringify(recipients)}`)

    if (recipients.length === 0) {
      console.warn(`[approve] no owner phones for restaurant ${params.id}. Check restaurants.whatsapp and owner rows in restaurant_team.`)
    } else {
      const results = await Promise.allSettled(recipients.map(async p => {
        const lang = await getLangByPhone(p)
        return sendWhatsApp(p, buildWelcomeMessage(before.name, lang), {
          context: 'account_notice', relatedId: params.id,
          template: { ...tpl.restaurantApprouve(before.name), lang },
        })
      }))
      results.forEach((r, i) => {
        const to = recipients[i]
        if (r.status === 'rejected') {
          console.error(`[approve] send rejected to=${to} reason=${String((r as PromiseRejectedResult).reason)}`)
        } else {
          const v = r.value
          console.log(`[approve] welcome to=${to} ok=${v.ok} status=${v.status} sid=${v.sid ?? '-'} twilioStatus=${v.twilioStatus ?? '-'}${v.error ? ` error=${v.error.slice(0, 120)}` : ''}`)
        }
      })
    }
  }

  return NextResponse.json({ ok: true, welcomedOwners: !wasAlreadyActive })
}
