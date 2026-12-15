import { PartnerStore, Partner } from './store';

/**
 * Legacy callback dispatcher inherited from the acquired gateway. Deliveries are
 * queued to an outbox; a separate worker (not part of this demo) POSTs them.
 */
export function enqueuePartnerWebhook(
  store: PartnerStore,
  partner: Partner,
  event: string,
  payload: unknown,
): void {
  store.webhookOutbox.push({
    partnerId: partner.id,
    url: partner.webhookUrl,
    event,
    payload,
    queuedAt: new Date().toISOString(),
  });
}
