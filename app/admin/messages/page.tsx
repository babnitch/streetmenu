'use client'

// Admin → 📨 Messages. Rendered standalone at /admin/messages and as a
// sub-tab inside the account dashboard (app/account/page.tsx).

import MessageLogPanel from '@/components/MessageLogPanel'
import FailedMessagesPanel from '@/components/FailedMessagesPanel'
import AuthCodesPanel from '@/components/AuthCodesPanel'
import { useBi } from '@/lib/languageContext'

export default function AdminMessagesPage() {
  const bi = useBi()

  return (
    <div>
      <div className="mb-5">
        <h1 className="text-2xl font-bold text-ink-primary">
          📨 {bi('Journal des messages', 'Message log')}
        </h1>
        <p className="text-sm text-ink-secondary mt-0.5">
          {bi(
            'Chaque WhatsApp et SMS envoyé, avec le statut de livraison réel (Twilio ou Meta).',
            'Every WhatsApp and SMS sent, with the real delivery status (Twilio or Meta).',
          )}
        </p>
      </div>

      <FailedMessagesPanel />
      <AuthCodesPanel />
      <MessageLogPanel showStats showFilters />
    </div>
  )
}
