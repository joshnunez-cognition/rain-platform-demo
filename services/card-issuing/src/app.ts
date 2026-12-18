import express, { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { ioDelay, Ledger } from './ledger';
import { CardStore, createStore } from './store';

interface FraudScoringInput {
  authorizationId: string;
  cardId: string;
  amountCents: number;
  merchant: string;
}

export class FraudVendorTimeoutError extends Error {}

export interface CardIssuingConfig {
  processorToken: string;
  /** Simulated latency for ledger I/O and the fraud check. */
  latencyMs: number;
  fraudScorer?: (authorization: FraudScoringInput) => Promise<void>;
}

const DEFAULT_CONFIG: CardIssuingConfig = {
  processorToken: process.env.PROCESSOR_TOKEN ?? 'proc_demo_local_only',
  latencyMs: 5,
};

function requireProcessor(token: string) {
  const expected = Buffer.from(token);
  return (req: Request, res: Response, next: NextFunction) => {
    const provided = Buffer.from(req.header('x-processor-token') ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    return next();
  };
}

export function createApp(store: CardStore = createStore(), overrides: Partial<CardIssuingConfig> = {}) {
  const config = { ...DEFAULT_CONFIG, ...overrides };
  const ledger = new Ledger(store, config.latencyMs);
  const scoreFraud = config.fraudScorer ?? (() => ioDelay(config.latencyMs));
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'card-issuing' }));

  const v1 = express.Router();
  v1.use(requireProcessor(config.processorToken));

  // Real-time authorization request forwarded by the card processor.
  v1.post('/cards/authorize', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { authorizationId, cardId, amountCents, merchant } = req.body ?? {};
      if (typeof authorizationId !== 'string' || !authorizationId) {
        return res.status(400).json({ error: 'invalid_authorization_id' });
      }
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        return res.status(400).json({ error: 'invalid_amount' });
      }
      if (typeof merchant !== 'string' || !merchant) {
        return res.status(400).json({ error: 'invalid_merchant' });
      }

      const card = store.cards.get(cardId);
      if (!card) return res.status(404).json({ error: 'card_not_found' });
      if (card.status !== 'active') {
        return res.status(402).json({ authorizationId, status: 'declined', reason: 'card_inactive' });
      }

      const dailySpend = await ledger.getDailySpend(card.id);
      if (dailySpend + amountCents > card.dailyLimitCents) {
        return res.status(402).json({ authorizationId, status: 'declined', reason: 'daily_limit_exceeded' });
      }

      const balance = await ledger.getBalance(card.accountId);
      if (balance < amountCents) {
        return res.status(402).json({ authorizationId, status: 'declined', reason: 'insufficient_funds' });
      }

      // Fraud/risk scoring call to the external vendor.
      try {
        await scoreFraud({ authorizationId, cardId: card.id, amountCents, merchant });
      } catch (err) {
        if (!(err instanceof FraudVendorTimeoutError)) throw err;
        return res.status(402).json({ authorizationId, status: 'declined', reason: 'fraud_vendor_timeout' });
      }

      const entry = await ledger.debit({
        accountId: card.accountId,
        cardId: card.id,
        authorizationId,
        amountCents,
        merchant,
      });

      return res.status(200).json({
        authorizationId,
        status: 'approved',
        ledgerEntryId: entry.id,
        amountCents,
      });
    } catch (err) {
      return next(err);
    }
  });

  v1.get('/cards/:cardId/spend', async (req: Request, res: Response) => {
    const card = store.cards.get(req.params.cardId);
    if (!card) return res.status(404).json({ error: 'card_not_found' });
    const dailySpendCents = await ledger.getDailySpend(card.id);
    return res.json({ cardId: card.id, dailySpendCents, dailyLimitCents: card.dailyLimitCents });
  });

  app.use('/v1', v1);
  return app;
}
