// What a WhatsApp provider returns for one send. lib/whatsapp.ts turns it
// into the message_log row, the retry queue entry and the SendResult.

export type ProviderName = 'twilio' | 'meta'

export interface ProviderSendResult {
  ok: boolean
  httpStatus: number            // provider HTTP status (0 on network error)
  id?: string                   // provider message id (Twilio SID / Meta wamid)
  providerStatus?: string       // provider's own status field when it gives one
  errorCode?: string | null     // provider error code
  errorDetail?: string          // short human message (logged)
  rawError?: string             // raw response prefix (returned to callers)
  from: string                  // sender as logged
  to: string                    // recipient as logged
}
