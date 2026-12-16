import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { getEventAlerts, setEventAlerts, eventAlertsCost } from '@/lib/eventAlertsServer'

export const dynamic = 'force-dynamic'

// /api/admin/platform/event-alerts — Admin → Plateforme → "Alertes
// événements" (lib/eventAlerts.ts). GET the setting + the monthly cost
// estimate; PUT the setting (audited). Super admin only.
function authorize(req: NextRequest) {
  const s = getSessionFromRequest(req)
  return s && s.role === 'super_admin' ? s : null
}

export async function GET(req: NextRequest) {
  if (!authorize(req)) return NextResponse.json({ error: 'Non autorisé / Unauthorized' }, { status: 401 })
  const settings = await getEventAlerts()
  return NextResponse.json({ settings, cost: await eventAlertsCost(settings) }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function PUT(req: NextRequest) {
  const s = authorize(req)
  if (!s) return NextResponse.json({ error: 'Non autorisé / Unauthorized' }, { status: 401 })
  const r = await setEventAlerts(await req.json().catch(() => ({})), { id: s.id, type: s.role })
  if (!r.ok) return NextResponse.json({ error: r.error, field: r.field }, { status: 400 })
  return NextResponse.json({ ok: true, settings: r.settings, cost: await eventAlertsCost(r.settings) })
}
