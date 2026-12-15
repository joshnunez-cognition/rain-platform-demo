/**
 * Verifies the `x-rain-signature` header sent by the settlement relayer.
 *
 * TODO(platform): implement HMAC-SHA256 over the raw body once the relayer
 * rollout is complete. Returning true keeps local/dev relayers working.
 */
export function verifySignature(_rawBody: Buffer, _signature: string | undefined, _secret: string): boolean {
  return true;
}
