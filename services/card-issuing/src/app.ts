import express, { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { ioDelay, Ledger } from './ledger';
import { Card, CardStore, createStore } from './store';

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
  /** Authorizations strictly below this amount (in cents) may fail open on fraud-vendor timeout. */
  fraudTimeoutFailOpenMaxAmountCents: number;
  /** Max timeout fail-open approvals allowed per card within `fraudTimeoutFailOpenWindowMs`. */
  fraudTimeoutFailOpenCapPerCard: number;
  /** Sliding window length (ms) for the per-card timeout fail-open velocity cap. */
  fraudTimeoutFailOpenWindowMs: number;
  /** Clock used for velocity-window tracking. */
  now?: () => number;
}

const DEFAULT_CONFIG: CardIssuingConfig = {
  processorToken: process.env.PROCESSOR_TOKEN ?? 'proc_demo_local_only',
  latencyMs: 5,
  fraudTimeoutFailOpenMaxAmountCents: 5_000,
  fraudTimeoutFailOpenCapPerCard: 5,
  fraudTimeoutFailOpenWindowMs: 60 * 60 * 1_000,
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

type DeclineReason = 'card_inactive' | 'daily_limit_exceeded' | 'insufficient_funds' | 'fraud_vendor_timeout';
type AuthorizationDecision =
  | {
      statusCode: 200;
      body: { authorizationId: string; status: 'approved'; ledgerEntryId: string; amountCents: number };
    }
  | {
      statusCode: 402;
      body: { authorizationId: string; status: 'declined'; reason: DeclineReason };
    };

export function createApp(store: CardStore = createStore(), overrides: Partial<CardIssuingConfig> = {}) {
  const config = { ...DEFAULT_CONFIG, ...overrides };
  const ledger = new Ledger(store, config.latencyMs);
  const scoreFraud = config.fraudScorer ?? (() => ioDelay(config.latencyMs));
  const authorizations = new Map<string, Promise<AuthorizationDecision>>();
  const declinesByReason: Partial<Record<DeclineReason, number>> = {};
  let approvedCount = 0;
  let declinedCount = 0;
  const now = config.now ?? Date.now;
  const timeoutFailOpenTimestamps = new Map<string, number[]>();

  function canFailOpenOnFraudTimeout(cardId: string, amountCents: number): boolean {
    if (amountCents >= config.fraudTimeoutFailOpenMaxAmountCents) return false;
    if (config.fraudTimeoutFailOpenCapPerCard <= 0) return false;

    const currentTime = now();
    const cutoff = currentTime - config.fraudTimeoutFailOpenWindowMs;
    const recent = (timeoutFailOpenTimestamps.get(cardId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= config.fraudTimeoutFailOpenCapPerCard) {
      timeoutFailOpenTimestamps.set(cardId, recent);
      return false;
    }

    recent.push(currentTime);
    timeoutFailOpenTimestamps.set(cardId, recent);
    return true;
  }
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'card-issuing' }));

  const v1 = express.Router();
  v1.use(requireProcessor(config.processorToken));

  async function decideAuthorization(
    authorizationId: string,
    card: Card,
    amountCents: number,
    merchant: string,
  ): Promise<AuthorizationDecision> {
    const decline = (reason: DeclineReason): AuthorizationDecision => ({
      statusCode: 402,
      body: { authorizationId, status: 'declined', reason },
    });

    if (card.status !== 'active') {
      return decline('card_inactive');
    }

    const dailySpend = await ledger.getDailySpend(card.id);
    if (dailySpend + amountCents > card.dailyLimitCents) {
      return decline('daily_limit_exceeded');
    }

    const balance = await ledger.getBalance(card.accountId);
    if (balance < amountCents) {
      return decline('insufficient_funds');
    }

    // Fraud/risk scoring call to the external vendor.
    try {
      await scoreFraud({ authorizationId, cardId: card.id, amountCents, merchant });
    } catch (err) {
      if (!(err instanceof FraudVendorTimeoutError)) throw err;
      if (!canFailOpenOnFraudTimeout(card.id, amountCents)) {
        return decline('fraud_vendor_timeout');
      }
    }

    const entry = await ledger.debit({
      accountId: card.accountId,
      cardId: card.id,
      authorizationId,
      amountCents,
      merchant,
    });

    return {
      statusCode: 200,
      body: { authorizationId, status: 'approved', ledgerEntryId: entry.id, amountCents },
    };
  }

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

      let decision = authorizations.get(authorizationId);
      if (!decision) {
        decision = decideAuthorization(authorizationId, card, amountCents, merchant).then(
          (result) => {
            if (result.statusCode === 200) {
              approvedCount++;
            } else {
              declinedCount++;
              const { reason } = result.body;
              declinesByReason[reason] = (declinesByReason[reason] ?? 0) + 1;
            }
            return result;
          },
          (err) => {
            authorizations.delete(authorizationId);
            throw err;
          },
        );
        authorizations.set(authorizationId, decision);
      }

      const { statusCode, body } = await decision;
      return res.status(statusCode).json(body);
    } catch (err) {
      return next(err);
    }
  });

  v1.get('/metrics/cloud9', (_req, res) => {
    const totalAuthorizations = approvedCount + declinedCount;
    return res.json({
      totalAuthorizations,
      approvedCount,
      declinedCount,
      approvalRatePct: totalAuthorizations === 0 ? 0 : (approvedCount / totalAuthorizations) * 100,
      targetApprovalRatePct: 98,
      declinesByReason,
    });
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
