import express, { Request, Response } from 'express';
import { ChainStore, createStore, findAccountByWallet } from './store';

export interface SettlementEvent {
  eventId: string;
  txHash: string;
  chain: string;
  token: string;
  to: string;
  amount: string;
  confirmations: number;
}

export interface ChainListenerConfig {
  webhookSecret: string;
  minConfirmations: number;
}

const DEFAULT_CONFIG: ChainListenerConfig = {
  webhookSecret: process.env.SETTLEMENT_WEBHOOK_SECRET ?? 'whsec_demo_local_only',
  minConfirmations: 12,
};

const SUPPORTED_CHAINS = new Set(['ethereum', 'base', 'solana']);

function parseEvent(body: unknown): SettlementEvent | string {
  const e = body as Partial<SettlementEvent> | undefined;
  if (!e || typeof e !== 'object') return 'invalid_body';
  if (typeof e.eventId !== 'string' || !e.eventId) return 'invalid_event_id';
  if (typeof e.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(e.txHash)) return 'invalid_tx_hash';
  if (typeof e.chain !== 'string' || !SUPPORTED_CHAINS.has(e.chain)) return 'unsupported_chain';
  if (typeof e.to !== 'string' || !e.to) return 'invalid_recipient';
  if (typeof e.amount !== 'string' || !/^[1-9][0-9]*$/.test(e.amount)) return 'invalid_amount';
  if (!Number.isInteger(e.confirmations)) return 'invalid_confirmations';
  if (typeof e.token !== 'string') return 'invalid_token';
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
    if (event.confirmations < config.minConfirmations) {
      return res.status(202).json({ status: 'pending_confirmations' });
    }

    const account = findAccountByWallet(store, event.to);
    if (!account) {
      return res.status(404).json({ error: 'unknown_wallet' });
    }

    const amountMicroUsdc = Number(event.amount);
    account.balanceMicroUsdc += amountMicroUsdc;
    store.credits.push({
      eventId: event.eventId,
      txHash: event.txHash,
      accountId: account.id,
      amountMicroUsdc,
      creditedAt: new Date().toISOString(),
    });

    return res.status(200).json({
      status: 'credited',
      accountId: account.id,
      balanceMicroUsdc: account.balanceMicroUsdc,
    });
  });

  app.get('/v1/accounts/:accountId/balance', (req: Request, res: Response) => {
    const account = store.accounts.get(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    return res.json({ accountId: account.id, balanceMicroUsdc: account.balanceMicroUsdc, token: 'USDC' });
  });

  return app;
}
