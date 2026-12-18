import express, { Request, Response } from 'express';
import { ChainStore, createStore, findAccountByWallet } from './store';

const DEFAULT_MIN_CONFIRMATIONS = { base: 2, solana: 1, ethereum: 12 };
type SupportedChain = keyof typeof DEFAULT_MIN_CONFIRMATIONS;

export interface SettlementEvent {
  eventId: string;
  txHash: string;
  chain: SupportedChain;
  token: string;
  to: string;
  amount: string;
  confirmations: number;
  emittedAt?: string;
}

export interface ChainListenerConfig {
  webhookSecret: string;
  minConfirmations?: Partial<Record<SupportedChain, number>>;
}

const DEFAULT_CONFIG: ChainListenerConfig = {
  webhookSecret: process.env.SETTLEMENT_WEBHOOK_SECRET ?? 'whsec_demo_local_only',
};

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseEvent(body: unknown): SettlementEvent | string {
  const e = body as Partial<SettlementEvent> | undefined;
  if (!e || typeof e !== 'object') return 'invalid_body';
  if (typeof e.eventId !== 'string' || !e.eventId) return 'invalid_event_id';
  if (typeof e.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(e.txHash)) return 'invalid_tx_hash';
  if (typeof e.chain !== 'string' || !Object.hasOwn(DEFAULT_MIN_CONFIRMATIONS, e.chain)) {
    return 'unsupported_chain';
  }
  if (typeof e.to !== 'string' || !e.to) return 'invalid_recipient';
  if (typeof e.amount !== 'string' || !/^[1-9][0-9]*$/.test(e.amount)) return 'invalid_amount';
  if (!Number.isInteger(e.confirmations)) return 'invalid_confirmations';
  if (typeof e.token !== 'string') return 'invalid_token';
  if (e.emittedAt !== undefined &&
      (typeof e.emittedAt !== 'string' || !ISO_TIMESTAMP.test(e.emittedAt) ||
       !Number.isFinite(Date.parse(e.emittedAt)))) {
    return 'invalid_emitted_at';
  }
  return e as SettlementEvent;
}

export function createApp(store: ChainStore = createStore(), config: ChainListenerConfig = DEFAULT_CONFIG) {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'chain-listener' }));

  app.get('/v1/metrics/cloud9', (_req, res) => {
    const latencies = store.credits.flatMap(({ latencyMs }) => latencyMs === undefined ? [] : [latencyMs]);
    latencies.sort((a, b) => a - b);
    const totalEvents = latencies.length;
    const under60sCount = latencies.filter((ms) => ms < 60_000).length;
    return res.json({
      totalEvents,
      under60sCount,
      under60sPct: totalEvents ? (under60sCount / totalEvents) * 100 : 0,
      p99LatencyMs: latencies[Math.ceil(totalEvents * 0.99) - 1] ?? 0,
      targetUnder60sPct: 99,
    });
  });

  // Settlement events are pushed by the on-chain relayer once a USDC transfer
  // into a customer deposit wallet reaches finality.
  app.post('/v1/webhooks/settlement', (req: Request, res: Response) => {
    const event = parseEvent(req.body);
    if (typeof event === 'string') {
      return res.status(400).json({ error: event });
    }
    if (event.token !== 'USDC') {
      return res.status(422).json({ error: 'unsupported_token' });
    }
    const previousReceipt = store.settlementReceipts.get(event.eventId);
    if (previousReceipt) {
      return res.status(200).json(previousReceipt);
    }

    const minConfirmations = config.minConfirmations?.[event.chain] ?? DEFAULT_MIN_CONFIRMATIONS[event.chain];
    if (event.confirmations < minConfirmations) {
      return res.status(202).json({ status: 'pending_confirmations' });
    }

    const account = findAccountByWallet(store, event.to);
    if (!account) {
      return res.status(404).json({ error: 'unknown_wallet' });
    }

    const amountMicroUsdc = Number(event.amount);
    const creditedAtMs = Date.now();
    account.balanceMicroUsdc += amountMicroUsdc;
    store.credits.push({
      eventId: event.eventId,
      txHash: event.txHash,
      accountId: account.id,
      amountMicroUsdc,
      creditedAt: new Date(creditedAtMs).toISOString(),
      ...(event.emittedAt === undefined ? {} : {
        latencyMs: Math.max(0, creditedAtMs - Date.parse(event.emittedAt)),
      }),
    });

    const receipt = {
      status: 'credited' as const,
      accountId: account.id,
      balanceMicroUsdc: account.balanceMicroUsdc,
    };
    store.settlementReceipts.set(event.eventId, receipt);
    return res.status(200).json(receipt);
  });

  app.get('/v1/accounts/:accountId/balance', (req: Request, res: Response) => {
    const account = store.accounts.get(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    return res.json({ accountId: account.id, balanceMicroUsdc: account.balanceMicroUsdc, token: 'USDC' });
  });

  return app;
}
