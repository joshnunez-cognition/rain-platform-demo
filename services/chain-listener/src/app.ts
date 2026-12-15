import express, { Request, Response } from 'express';
import { SIGNATURE_HEADER, verifySignature } from './signature';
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

const DEV_WEBHOOK_SECRET = 'whsec_demo_local_only';
const DEV_ENVIRONMENTS = new Set(['development', 'test']);

/**
 * Outside NODE_ENV=development|test the service refuses to start without
 * SETTLEMENT_WEBHOOK_SECRET; the demo fallback secret is for local use only.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ChainListenerConfig {
  let webhookSecret = env.SETTLEMENT_WEBHOOK_SECRET;
  if (!webhookSecret) {
    if (!DEV_ENVIRONMENTS.has(env.NODE_ENV ?? '')) {
      throw new Error('SETTLEMENT_WEBHOOK_SECRET must be set (fallback secret is only allowed when NODE_ENV is development or test)');
    }
    webhookSecret = DEV_WEBHOOK_SECRET;
  }
  return { webhookSecret, minConfirmations: 12 };
}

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

export function createApp(store: ChainStore = createStore(), config: ChainListenerConfig = loadConfig()) {
  if (!config.webhookSecret) {
    throw new Error('webhookSecret must be a non-empty string');
  }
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
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!verifySignature(rawBody, req.get(SIGNATURE_HEADER), config.webhookSecret)) {
      return res.status(401).json({ error: 'invalid_signature' });
    }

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
