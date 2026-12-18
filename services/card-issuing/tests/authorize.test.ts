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

    it('replays the original approval after the authorization uses up the daily limit', async () => {
      const body = { authorizationId: 'auth_retry', cardId: 'card_4242', amountCents: 100_000, merchant: 'Hotel' };
      const original = await authorize(body);
      const retry = await authorize(body);

      expect(original.status).toBe(200);
      expect(retry.status).toBe(original.status);
      expect(retry.body).toEqual(original.body);
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(900_000);
      expect(store.ledger).toHaveLength(1);
    });

    it('debits only once when requests with the same authorization ID overlap', async () => {
      const body = { authorizationId: 'auth_overlap', cardId: 'card_4242', amountCents: 3_000, merchant: 'Hotel' };
      const [original, retry] = await Promise.all([authorize(body), authorize(body)]);

      expect(original.status).toBe(200);
      expect(retry.status).toBe(original.status);
      expect(retry.body).toEqual(original.body);
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(997_000);
      expect(store.ledger).toHaveLength(1);
    });

    it.each([
      [{ amountCents: 0 }, 400, 'invalid_amount'],
      [{ merchant: '' }, 400, 'invalid_merchant'],
      [{ cardId: 'card_nope' }, 404, 'card_not_found'],
    ])('rejects invalid retry payload %p even when its ID has a decision', async (overrides, status, error) => {
      const body = { authorizationId: 'auth_invalid_retry', cardId: 'card_4242', amountCents: 100, merchant: 'Gas' };
      const original = await authorize(body);
      expect(original.status).toBe(200);

      const retry = await authorize({ ...body, ...overrides });
      expect(retry.status).toBe(status);
      expect(retry.body).toEqual({ error });
      expect(store.accounts.get('acct_1001')!.balanceCents).toBe(999_900);
      expect(store.ledger).toHaveLength(1);
    });

    it('replays the original decline even after the card becomes active', async () => {
      const body = { authorizationId: 'auth_declined', cardId: 'card_0005', amountCents: 100, merchant: 'Gas' };
      const original = await authorize(body);
      store.cards.get('card_0005')!.status = 'active';
      const retry = await authorize(body);

      expect(original.status).toBe(402);
      expect(original.body.reason).toBe('card_inactive');
      expect(retry.status).toBe(original.status);
      expect(retry.body).toEqual(original.body);
      expect(store.accounts.get('acct_1002')!.balanceCents).toBe(50_000);
      expect(store.ledger).toHaveLength(0);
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

  describe('GET /v1/metrics/cloud9', () => {
    const metrics = () => request(app).get('/v1/metrics/cloud9').set('x-processor-token', TOKEN);

    it('requires the processor token', async () => {
      const res = await request(app).get('/v1/metrics/cloud9');
      expect(res.status).toBe(401);
    });

    it('returns zero metrics before any authorization decisions', async () => {
      const res = await metrics();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        totalAuthorizations: 0,
        approvedCount: 0,
        declinedCount: 0,
        approvalRatePct: 0,
        targetApprovalRatePct: 98,
        declinesByReason: {},
      });
    });

    it('replays a fraud-vendor timeout and counts it only once', async () => {
      const body = { authorizationId: 'auth_timeout_retry', cardId: 'card_4242', amountCents: 499, merchant: 'Coffee' };
      const fraudScorer = jest.fn().mockRejectedValueOnce(new FraudVendorTimeoutError('Fraud vendor timed out'));
      app = createApp(store, { processorToken: TOKEN, latencyMs: 0, fraudScorer });

      const original = await authorize(body);
      const retry = await authorize(body);

      expect(original.status).toBe(402);
      expect(retry.status).toBe(original.status);
      expect(retry.body).toEqual(original.body);
      expect(fraudScorer).toHaveBeenCalledTimes(1);
      expect(store.ledger).toHaveLength(0);

      const res = await metrics();
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        totalAuthorizations: 1,
        approvedCount: 0,
        declinedCount: 1,
        declinesByReason: { fraud_vendor_timeout: 1 },
      });
    });

    it('counts each approval and decline once, excluding non-decisions', async () => {
      const approval = { authorizationId: 'auth_ok', cardId: 'card_4242', amountCents: 100, merchant: 'Gas' };
      const decline = { ...approval, authorizationId: 'auth_frozen', cardId: 'card_0005' };
      await Promise.all([authorize(approval), authorize(approval)]);
      await authorize({ ...approval, authorizationId: 'auth_ok_2' });
      await authorize(decline);
      await authorize(decline);
      await authorize({ ...approval, authorizationId: 'auth_limit', amountCents: 100_001 });
      store.accounts.get('acct_1001')!.balanceCents = 0;
      await authorize({ ...approval, authorizationId: 'auth_balance' });
      await authorize({ ...approval, authorizationId: 'auth_malformed', amountCents: 0 });
      await authorize({ ...approval, authorizationId: 'auth_unknown', cardId: 'card_nope' });

      const res = await metrics();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        totalAuthorizations: 5,
        approvedCount: 2,
        declinedCount: 3,
        approvalRatePct: 40,
        targetApprovalRatePct: 98,
        declinesByReason: { card_inactive: 1, daily_limit_exceeded: 1, insufficient_funds: 1 },
      });
    });
  });
});
