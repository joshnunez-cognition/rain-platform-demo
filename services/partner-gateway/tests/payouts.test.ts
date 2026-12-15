import request from 'supertest';
import { createApp } from '../src/app';
import { createStore, PartnerStore } from '../src/store';

const ACME_KEY = 'pk_test_acme_7f3c9a1e';

describe('partner-gateway', () => {
  let store: PartnerStore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    store = createStore();
    app = createApp(store);
  });

  describe('authentication', () => {
    it('rejects requests without an API key', async () => {
      const res = await request(app).get('/v1/partners/me');
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('missing_api_key');
    });

    it('rejects an unknown API key', async () => {
      const res = await request(app).get('/v1/partners/me').set('x-api-key', 'pk_test_nope');
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_api_key');
    });

    it('resolves the partner for a valid API key', async () => {
      const res = await request(app).get('/v1/partners/me').set('x-api-key', ACME_KEY);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: 'partner_acme', name: 'Acme Remittance Co.' });
    });
  });

  describe('GET /v1/partners/:partnerId/balance', () => {
    it('returns the authenticated partner balance', async () => {
      const res = await request(app)
        .get('/v1/partners/partner_acme/balance')
        .set('x-api-key', ACME_KEY);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ partnerId: 'partner_acme', balanceCents: 5_000_000, currency: 'USD' });
    });
  });

  describe('partner ownership', () => {
    it.each([
      ['get', '/v1/partners/partner_globex/balance'],
      ['get', '/v1/partners/partner_globex/payouts'],
    ] as const)('forbids %s %s with another partner key', async (method, path) => {
      const res = await request(app)[method](path).set('x-api-key', ACME_KEY);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'forbidden' });
    });
  });

  describe('POST /v1/partners/:partnerId/payouts', () => {
    it('creates a payout and debits the partner balance', async () => {
      const res = await request(app)
        .post('/v1/partners/partner_acme/payouts')
        .set('x-api-key', ACME_KEY)
        .send({ amountCents: 125_000, destination: 'acct_ext_acme_ops' });

      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^po_/);
      expect(res.body.status).toBe('pending');
      expect(res.body.remainingBalanceCents).toBe(4_875_000);
      expect(store.partners.get('partner_acme')!.balanceCents).toBe(4_875_000);
      expect(store.payouts).toHaveLength(1);
    });

    it('queues a payout.created webhook callback to the partner', async () => {
      await request(app)
        .post('/v1/partners/partner_acme/payouts')
        .set('x-api-key', ACME_KEY)
        .send({ amountCents: 10_000, destination: 'acct_ext_acme_ops' });

      expect(store.webhookOutbox).toHaveLength(1);
      expect(store.webhookOutbox[0]).toMatchObject({
        partnerId: 'partner_acme',
        url: 'https://hooks.acme.example/rain',
        event: 'payout.created',
      });
    });

    it('rejects a payout that exceeds the available balance', async () => {
      const res = await request(app)
        .post('/v1/partners/partner_acme/payouts')
        .set('x-api-key', ACME_KEY)
        .send({ amountCents: 5_000_001, destination: 'acct_ext_acme_ops' });

      expect(res.status).toBe(422);
      expect(res.body.error).toBe('insufficient_funds');
      expect(store.partners.get('partner_acme')!.balanceCents).toBe(5_000_000);
    });

    it.each([0, -100, 12.5, '100'])('rejects invalid amount %p', async (amountCents) => {
      const res = await request(app)
        .post('/v1/partners/partner_acme/payouts')
        .set('x-api-key', ACME_KEY)
        .send({ amountCents, destination: 'acct_ext_acme_ops' });
      expect(res.status).toBe(400);
    });

    it("forbids a partner from paying out another partner's balance", async () => {
      const res = await request(app)
        .post('/v1/partners/partner_globex/payouts')
        .set('x-api-key', ACME_KEY)
        .send({ amountCents: 25_000_000, destination: 'acct_ext_mallory' });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'forbidden' });
      expect(store.partners.get('partner_globex')!.balanceCents).toBe(25_000_000);
      expect(store.partners.get('partner_acme')!.balanceCents).toBe(5_000_000);
      expect(store.payouts).toHaveLength(0);
      expect(store.webhookOutbox).toHaveLength(0);
    });

    it.each(['partner_globex', 'partner_unknown'])(
      'returns 403 before validating the body for foreign partner %p',
      async (partnerId) => {
        const res = await request(app)
          .post(`/v1/partners/${partnerId}/payouts`)
          .set('x-api-key', ACME_KEY)
          .send({});
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: 'forbidden' });
      },
    );

    it('requires an API key', async () => {
      const res = await request(app)
        .post('/v1/partners/partner_acme/payouts')
        .send({ amountCents: 100, destination: 'acct_ext_acme_ops' });
      expect(res.status).toBe(401);
      expect(store.payouts).toHaveLength(0);
    });
  });
});
