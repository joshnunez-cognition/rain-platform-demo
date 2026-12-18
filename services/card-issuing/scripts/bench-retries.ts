import { resolve } from 'path';
import request from 'supertest';
import { createApp } from '../src/app';

const processorToken = 'proc_benchmark';
const targetApprovalRatePct = 98;

async function replay(appFactory: typeof createApp, version: string) {
  const app = appFactory(undefined, { processorToken, latencyMs: 0 });
  let uniqueApprovals = 0;
  let requestApprovals = 0;
  let requests = 0;

  for (let i = 0; i < 100; i++) {
    const body = {
      authorizationId: `bench_${i}`,
      cardId: i < 98 ? 'card_4242' : 'card_0005',
      amountCents: 1_000,
      merchant: 'Synthetic purchase',
    };
    const attempts = i < 10 ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const res = await request(app).post('/v1/cards/authorize').set('x-processor-token', processorToken).send(body);
      if (res.status !== 200 && res.status !== 402) {
        throw new Error(`Unexpected status ${res.status} for ${body.authorizationId}`);
      }
      requests++;
      if (res.status === 200) {
        requestApprovals++;
        if (attempt === 0) uniqueApprovals++;
      }
    }
  }

  return {
    version,
    uniqueApprovals: `${uniqueApprovals}/100`,
    uniqueApprovalRate: `${uniqueApprovals.toFixed(2)}%`,
    requestApprovals: `${requestApprovals}/${requests}`,
    requestApprovalRate: `${((requestApprovals / requests) * 100).toFixed(2)}%`,
    meetsTarget: uniqueApprovals >= targetApprovalRatePct,
  };
}

async function main() {
  const baselineAppPath = process.argv[2];
  if (!baselineAppPath) throw new Error('Pass the path to the baseline card-issuing src/app.ts');
  const baseline: typeof import('../src/app') = await import(resolve(baselineAppPath));
  console.table([await replay(baseline.createApp, 'before'), await replay(createApp, 'after')]);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
