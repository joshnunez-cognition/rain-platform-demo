import request from 'supertest';
import { createApp, FraudVendorTimeoutError } from '../src/app';
import { CardStore, createStore } from '../src/store';

const TOKEN = 'proc_test_token';

describe('card-issuing', () => {
  let store: CardStore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    store = createStore();
    app = createApp(store, { processorToken: TOKEN, latencyMs: 0 });
  });

  const authorize = (body: Record<string, unknown>) =>
    request(app).post('/v1/cards/authorize').set('x-processor-token', TOKEN).send(body);

  it('rejects callers without the processor token', async () => {
    const res = await request(app)
      .post('/v1/cards/authorize')
      .send({ authorizationId: 'auth_1', cardId: 'card_4242', amountCents: 100, merchant: 'Coffee' });
    expect(res.status).toBe(401);
    expect(store.ledger).toHaveLength(0);
  });

  describe('POST /v1/cards/authorize', () => {
    it('approves an authorization within the daily limit and debits the ledger', async () => {
      const res = await authorize({
        authorizationId: 'auth_001',
        cardId: 'card_4242',
        amountCents: 4_500,
        merchant: 'Blue Bottle Coffee',
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ authorizationId: 'auth_001', status: 'approved', amountCents: 4_500 });
      expect(res.body.ledgerEntryId).toMatch(/^le_/);
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(995_500);
      expect(store.ledger).toHaveLength(1);
    });

    it('accumulates sequential authorizations toward the daily spend', async () => {
      await authorize({ authorizationId: 'auth_a', cardId: 'card_4242', amountCents: 30_000, merchant: 'Airline' });
      await authorize({ authorizationId: 'auth_b', cardId: 'card_4242', amountCents: 20_000, merchant: 'Hotel' });

      const res = await request(app).get('/v1/cards/card_4242/spend').set('x-processor-token', TOKEN);
      expect(res.body).toEqual({ cardId: 'card_4242', dailySpendCents: 50_000, dailyLimitCents: 100_000 });
    });

    it('declines a single authorization over the daily limit', async () => {
      const res = await authorize({
        authorizationId: 'auth_big',
        cardId: 'card_4242',
        amountCents: 100_001,
        merchant: 'Electronics Store',
      });

      expect(res.status).toBe(402);
      expect(res.body).toEqual({ authorizationId: 'auth_big', status: 'declined', reason: 'daily_limit_exceeded' });
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(1_000_000);
      expect(store.ledger).toHaveLength(0);
    });

    it('declines without debiting when fraud scoring times out on a small purchase', async () => {
      const body = { authorizationId: 'auth_timeout', cardId: 'card_4242', amountCents: 499, merchant: 'Coffee' };
      const fraudScorer = jest.fn().mockRejectedValue(new FraudVendorTimeoutError('Fraud vendor timed out'));
      app = createApp(store, { processorToken: TOKEN, latencyMs: 0, fraudScorer });

      const res = await authorize(body);

      expect(fraudScorer).toHaveBeenCalledWith(body);
      expect(res.status).toBe(402);
      expect(res.body).toEqual({ authorizationId: body.authorizationId, status: 'declined', reason: 'fraud_vendor_timeout' });
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(1_000_000);
      expect(store.ledger).toHaveLength(0);
    });

    it('declines once sequential spend would exceed the daily limit', async () => {
      await authorize({ authorizationId: 'auth_1', cardId: 'card_4242', amountCents: 80_000, merchant: 'Jeweler' });
      const res = await authorize({ authorizationId: 'auth_2', cardId: 'card_4242', amountCents: 30_000, merchant: 'Jeweler' });

      expect(res.status).toBe(402);
      expect(res.body.reason).toBe('daily_limit_exceeded');
      expect(store.ledger).toHaveLength(1);
    });

    it('declines authorizations on a frozen card', async () => {
      const res = await authorize({ authorizationId: 'auth_f', cardId: 'card_0005', amountCents: 100, merchant: 'Gas' });
      expect(res.status).toBe(402);
      expect(res.body.reason).toBe('card_inactive');
    });

    it('returns 404 for an unknown card', async () => {
      const res = await authorize({ authorizationId: 'auth_x', cardId: 'card_nope', amountCents: 100, merchant: 'Gas' });
      expect(res.status).toBe(404);
    });

    it.each([
      [{ amountCents: 0 }, 'invalid_amount'],
      [{ amountCents: 9.99 }, 'invalid_amount'],
      [{ authorizationId: '' }, 'invalid_authorization_id'],
      [{ merchant: '' }, 'invalid_merchant'],
    ])('rejects malformed request %p', async (overrides, error) => {
      const res = await authorize({
        authorizationId: 'auth_v',
        cardId: 'card_4242',
        amountCents: 100,
        merchant: 'Gas',
        ...overrides,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    });
  });
});
