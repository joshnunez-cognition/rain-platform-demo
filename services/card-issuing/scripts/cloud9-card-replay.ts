import request from 'supertest';
import { createApp, FraudVendorTimeoutError } from '../src/app';

const processorToken = 'proc_cloud9_replay';
const activeCardId = 'card_4242';

function makeTimeoutAuthorizations() {
  let seed = 9;
  return Array.from({ length: 4 }, (_, i) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return {
      authorizationId: `cloud9_timeout_${i}`,
      cardId: activeCardId,
      amountCents: 100 + (seed % 401),
      merchant: 'Synthetic small purchase',
    };
  });
}

async function main() {
  const timeoutAuthorizations = makeTimeoutAuthorizations();
  const timeoutIds = new Set(timeoutAuthorizations.map(({ authorizationId }) => authorizationId));
  const app = createApp(undefined, {
    processorToken,
    latencyMs: 0,
    fraudScorer: async ({ authorizationId }) => {
      if (timeoutIds.has(authorizationId)) throw new FraudVendorTimeoutError('Fraud vendor timed out');
    },
  });
  const processor = request(app);
  const unique = new Set<string>();
  const approved = new Set<string>();

  async function authorize(body: (typeof timeoutAuthorizations)[number]) {
    const res = await processor.post('/v1/cards/authorize').set('x-processor-token', processorToken).send(body);
    if (res.status !== 200 && res.status !== 402) {
      throw new Error(`Unexpected status ${res.status} for ${body.authorizationId}`);
    }
    unique.add(body.authorizationId);
    if (res.status === 200) approved.add(body.authorizationId);
  }

  for (let i = 0; i < 100; i++) {
    // Score the four timeouts after the retries and before the card reaches its daily limit.
    if (i === 10) {
      for (const body of timeoutAuthorizations) await authorize(body);
    }
    const body = {
      authorizationId: `cloud9_${i}`,
      cardId: i < 98 ? activeCardId : 'card_0005',
      amountCents: 1_000,
      merchant: 'Synthetic purchase',
    };
    await authorize(body);
    if (i < 10) await authorize(body);
  }

  const rate = ((approved.size / unique.size) * 100).toFixed(2);
  console.log(`Cloud 9 approval rate: ${rate}% (${approved.size}/${unique.size} unique authorizations approved)`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
