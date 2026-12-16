'use client'

// Admin → Plateforme → "Alertes événements" (super admin): weekly digest or
// one alert per event, digest day + time (Douala), immediate alert for
// events à la une. The estimated monthly cost follows the choices before
// saving (lib/eventAlerts.ts). Every save is audited.

import { useEffect, useMemo, useState } from 'react'
import { useBi } from '@/lib/languageContext'
import {
  DAY_LABELS, MARKETING_FCFA_PER_MESSAGE, estimateMonthlyCost,
  type EventAlertSettings, type CostInput,
} from '@/lib/eventAlerts'
import { formatFCFA } from '@/lib/money'

export default function AdminEventAlertsPanel() {
  const bi = useBi()
  const [s, setS] = useState<EventAlertSettings | null>(null)
  const [input, setInput] = useState<CostInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    fetch('/api/admin/platform/event-alerts', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(d => {
      if (!d) return
      setS(d.settings); setInput(d.cost?.input ?? null)
    }).catch(() => null)
  }, [])

  const cost = useMemo(() => (s && input ? estimateMonthlyCost(s, input) : null), [s, input])

  async function save() {
    if (!s) return
    setBusy(true); setMsg(null)
    const r = await fetch('/api/admin/platform/event-alerts', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }).catch(() => null)
    const d = r ? await r.json().catch(() => ({})) : {}
    setBusy(false)
    if (r?.ok) { setS(d.settings); setInput(d.cost?.input ?? input); setMsg({ ok: true, text: bi('✅ Enregistré', '✅ Saved') }) }
    else setMsg({ ok: false, text: String(d?.error ?? 'Erreur / Error').split(' / ')[0] })
  }

  const set = (patch: Partial<EventAlertSettings>) => setS(v => (v ? { ...v, ...patch } : v))

  return (
    <section className="bg-white rounded-2xl shadow-sm p-5">
      <h2 className="font-bold text-ink-primary">🎉 {bi('Alertes événements', 'Event alerts')}</h2>
      <p className="text-xs text-ink-tertiary mt-1">
        {bi('Comment les abonnés WhatsApp apprennent les nouveaux événements de leur ville.', 'How WhatsApp subscribers hear about new events in their city.')}
      </p>
      {!s ? <p className="mt-4 text-ink-tertiary">…</p> : (
        <div className="mt-4 space-y-4">
          <label className="block">
            <span className="text-xs font-semibold text-ink-secondary">{bi('Alertes événements', 'Event alerts')}</span>
            <select value={s.mode} onChange={e => set({ mode: e.target.value as EventAlertSettings['mode'] })}
              className="mt-1 w-full border border-divider rounded-xl px-3 py-2 text-sm outline-none focus:border-brand bg-white">
              <option value="weekly">{bi('Hebdomadaire (un résumé par ville)', 'Weekly (one digest per city)')}</option>
              <option value="each">{bi('À chaque événement', 'For each event')}</option>
            </select>
          </label>
          {s.mode === 'weekly' && (
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-semibold text-ink-secondary">{bi('Jour', 'Day')}</span>
                <select value={s.day} onChange={e => set({ day: Number(e.target.value) })}
                  className="mt-1 w-full border border-divider rounded-xl px-3 py-2 text-sm outline-none focus:border-brand bg-white">
                  {DAY_LABELS.map((d, i) => <option key={i} value={i}>{bi(d.fr, d.en)}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="text-xs font-semibold text-ink-secondary">{bi('Heure (Douala)', 'Time (Douala)')}</span>
                <input type="time" value={s.time} onChange={e => set({ time: e.target.value })}
                  className="mt-1 w-full border border-divider rounded-xl px-3 py-2 text-sm outline-none focus:border-brand" />
              </label>
            </div>
          )}
          <label className="flex items-start gap-2 text-sm text-ink-primary">
            <input type="checkbox" checked={s.featured_immediate} onChange={e => set({ featured_immediate: e.target.checked })} className="mt-1" />
            <span>
              {bi('Alerte immédiate pour les événements à la une', 'Immediate alert for featured events')}
              <span className="block text-xs text-ink-tertiary">{bi('S\'applique dans les deux modes.', 'Applies in both modes.')}</span>
            </span>
          </label>
          {cost && input && (
            <div className="rounded-xl bg-surface-muted p-3 text-sm">
              <p className="font-semibold text-ink-primary">
                {bi('Coût estimé', 'Estimated cost')} : ~{formatFCFA(cost.fcfaPerMonth)} / {bi('mois', 'month')}
              </p>
              <p className="text-xs text-ink-tertiary mt-1">
                {bi(
                  `${input.subscribers} abonné(s) · ~${cost.messagesPerMonth} message(s) par mois × ~${MARKETING_FCFA_PER_MESSAGE} FCFA. Pire cas : chaque message hors de la fenêtre de 24 h (modèle marketing Meta). Calculé sur les événements des 30 derniers jours.`,
                  `${input.subscribers} subscriber(s) · ~${cost.messagesPerMonth} message(s) a month × ~${MARKETING_FCFA_PER_MESSAGE} FCFA. Worst case: every message outside the 24 h window (Meta marketing template). Based on the last 30 days of events.`,
                )}
              </p>
            </div>
          )}
          <button type="button" onClick={save} disabled={busy}
            className="bg-brand hover:bg-brand-dark disabled:opacity-50 text-white px-5 py-2.5 rounded-xl text-sm font-semibold">
            {busy ? '…' : bi('Enregistrer', 'Save')}
          </button>
          {msg && <p className={`text-sm ${msg.ok ? 'text-emerald-700' : 'text-danger'}`}>{msg.text}</p>}
        </div>
      )}
    </section>
  )
}
