import crypto from 'crypto';

export const SIGNATURE_HEADER = 'x-rain-signature';

export function computeSignature(rawBody: Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Verifies the `x-rain-signature` header sent by the settlement relayer: a hex
 * HMAC-SHA256 of the raw request body keyed with the shared webhook secret.
 */
export function verifySignature(rawBody: Buffer | undefined, signature: string | undefined, secret: string): boolean {
  if (!rawBody || !secret || typeof signature !== 'string' || !/^[0-9a-fA-F]+$/.test(signature)) return false;
  const expected = Buffer.from(computeSignature(rawBody, secret), 'hex');
  const provided = Buffer.from(signature, 'hex');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}
