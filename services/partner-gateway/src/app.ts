import express, { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { authenticatePartner } from './auth';
import { createStore, PartnerStore, Payout } from './store';
import { enqueuePartnerWebhook } from './webhooks';

export function createApp(store: PartnerStore = createStore()) {
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'partner-gateway' }));

  const v1 = express.Router();
  v1.use(authenticatePartner(store));

  v1.get('/partners/me', (req: Request, res: Response) => {
    const partner = req.partner!;
    res.json({ id: partner.id, name: partner.name });
  });

  v1.get('/partners/:partnerId/balance', (req: Request, res: Response) => {
    if (req.partner!.id !== req.params.partnerId) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const partner = store.partners.get(req.params.partnerId)!;
    return res.json({ partnerId: partner.id, balanceCents: partner.balanceCents, currency: 'USD' });
  });

  v1.post('/partners/:partnerId/payouts', (req: Request, res: Response) => {
    const { amountCents, destination } = req.body ?? {};
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      return res.status(400).json({ error: 'invalid_amount' });
    }
    if (typeof destination !== 'string' || destination.length === 0) {
      return res.status(400).json({ error: 'invalid_destination' });
    }

    const partner = store.partners.get(req.params.partnerId);
    if (!partner) {
      return res.status(404).json({ error: 'partner_not_found' });
    }
    if (partner.balanceCents < amountCents) {
      return res.status(422).json({ error: 'insufficient_funds' });
    }

    partner.balanceCents -= amountCents;
    const payout: Payout = {
      id: `po_${randomUUID()}`,
      partnerId: partner.id,
      amountCents,
      destination,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.payouts.push(payout);
    enqueuePartnerWebhook(store, partner, 'payout.created', payout);

    return res.status(201).json({ ...payout, remainingBalanceCents: partner.balanceCents });
  });

  v1.get('/partners/:partnerId/payouts', (req: Request, res: Response) => {
    if (req.partner!.id !== req.params.partnerId) {
      return res.status(403).json({ error: 'forbidden' });
    }
    return res.json({ data: store.payouts.filter((p) => p.partnerId === req.params.partnerId) });
  });

  app.use('/v1', v1);
  return app;
}
