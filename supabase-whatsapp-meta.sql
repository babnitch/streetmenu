-- ============================================================================
-- WHATSAPP ON META CLOUD API (provider switch, lib/whatsapp.ts)
-- ----------------------------------------------------------------------------
-- message_log.provider        — 'twilio' | 'meta' (twilio_sid holds the
--                               provider message id: Twilio SID or Meta wamid)
-- message_log.template        — the Meta template used (name + params, no
--                               secrets), so a failed send can be retried
-- message_retry_queue.template — the template to resend with (name + params)
-- whatsapp_contacts           — when each number last wrote to the bot: the
--                               24-hour window (free text inside, template
--                               outside). Operational, not business data.
-- whatsapp_inbound_seen       — Meta message ids already handled: Meta
--                               retries a webhook for days, so a message is
--                               processed once. Temporary data, hard-deleted
--                               after 7 days (like verification codes).
--
-- Service-role only (RLS on, no policies). Idempotent — safe to re-run.
-- The code works without this SQL while WHATSAPP_PROVIDER is 'twilio'.
-- ============================================================================

ALTER TABLE message_log ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'twilio';
ALTER TABLE message_log ADD COLUMN IF NOT EXISTS template JSONB;
ALTER TABLE message_retry_queue ADD COLUMN IF NOT EXISTS template JSONB;

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  phone            TEXT PRIMARY KEY,
  last_inbound_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE whatsapp_contacts ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS whatsapp_inbound_seen (
  message_id  TEXT PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS whatsapp_inbound_seen_created_idx ON whatsapp_inbound_seen (created_at);
ALTER TABLE whatsapp_inbound_seen ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
