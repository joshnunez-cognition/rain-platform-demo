import request from 'supertest';
import { createApp } from '../src/app';
import { ChainStore, createStore } from '../src/store';

const WALLET = '0x8ba1f109551bd432803012645ac136ddd64dba72';

function settlementEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt_01J9ZK3Q7M2X',
    txHash: '0x' + 'a1'.repeat(32),
    chain: 'base',
    token: 'USDC',
    to: WALLET,
    amount: '250000000',
    confirmations: 12,
    ...overrides,
  };
}

describe('chain-listener', () => {
  let store: ChainStore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    store = createStore();
    app = createApp(store);
  });

  it('reports health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.service).toBe('chain-listener');
  });

  describe('POST /v1/webhooks/settlement', () => {
    it('credits the account once for a confirmed USDC settlement', async () => {
      const res = await request(app).post('/v1/webhooks/settlement').send(settlementEvent());

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'credited', accountId: 'acct_1001', balanceMicroUsdc: 250_000_000 });
      expect(store.accounts.get('acct_1001')!.balanceMicroUsdc).toBe(250_000_000);
      expect(store.credits).toHaveLength(1);
      expect(store.credits[0]).toMatchObject({ eventId: 'evt_01J9ZK3Q7M2X', accountId: 'acct_1001' });
    });

    it('matches deposit wallets case-insensitively', async () => {
      const res = await request(app)
        .post('/v1/webhooks/settlement')
        .send(settlementEvent({ to: WALLET.toUpperCase().replace('0X', '0x') }));
      expect(res.status).toBe(200);
      expect(res.body.accountId).toBe('acct_1001');
    });

    it('holds events that have not reached finality', async () => {
      const res = await request(app).post('/v1/webhooks/settlement').send(settlementEvent({ confirmations: 3 }));
      expect(res.status).toBe(202);
      expect(res.body.status).toBe('pending_confirmations');
      expect(store.accounts.get('acct_1001')!.balanceMicroUsdc).toBe(0);
    });

    it('rejects non-USDC tokens', async () => {
      const res = await request(app).post('/v1/webhooks/settlement').send(settlementEvent({ token: 'USDT' }));
      expect(res.status).toBe(422);
      expect(store.credits).toHaveLength(0);
    });

    it('returns 404 for an unknown deposit wallet', async () => {
      const res = await request(app)
        .post('/v1/webhooks/settlement')
        .send(settlementEvent({ to: '0x0000000000000000000000000000000000000001' }));
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('unknown_wallet');
    });

    it.each([
      [{ txHash: 'not-a-hash' }, 'invalid_tx_hash'],
      [{ amount: '-5' }, 'invalid_amount'],
      [{ amount: '1.5' }, 'invalid_amount'],
      [{ chain: 'dogecoin' }, 'unsupported_chain'],
      [{ eventId: '' }, 'invalid_event_id'],
    ])('rejects malformed event %p', async (overrides, error) => {
      const res = await request(app).post('/v1/webhooks/settlement').send(settlementEvent(overrides));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    });
  });

  describe('GET /v1/accounts/:accountId/balance', () => {
    it('returns the USDC balance', async () => {
      const res = await request(app).get('/v1/accounts/acct_1002/balance');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accountId: 'acct_1002', balanceMicroUsdc: 1_000_000_000, token: 'USDC' });
    });
  });
});
