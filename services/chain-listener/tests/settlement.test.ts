import request from 'supertest';
import { createApp, loadConfig } from '../src/app';
import { computeSignature, verifySignature } from '../src/signature';
import { ChainStore, createStore } from '../src/store';

const WALLET = '0x8ba1f109551bd432803012645ac136ddd64dba72';
const SECRET = 'whsec_test_secret';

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

  function postSettlement(body: unknown, signature: string | null = computeSignature(Buffer.from(JSON.stringify(body)), SECRET)) {
    const req = request(app).post('/v1/webhooks/settlement').set('content-type', 'application/json');
    if (signature !== null) req.set('x-rain-signature', signature);
    return req.send(JSON.stringify(body));
  }

  beforeEach(() => {
    store = createStore();
    app = createApp(store, { webhookSecret: SECRET, minConfirmations: 12 });
  });

  it('reports health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.service).toBe('chain-listener');
  });

  describe('POST /v1/webhooks/settlement', () => {
    it('credits the account once for a confirmed USDC settlement', async () => {
      const res = await postSettlement(settlementEvent());

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'credited', accountId: 'acct_1001', balanceMicroUsdc: 250_000_000 });
      expect(store.accounts.get('acct_1001')!.balanceMicroUsdc).toBe(250_000_000);
      expect(store.credits).toHaveLength(1);
      expect(store.credits[0]).toMatchObject({ eventId: 'evt_01J9ZK3Q7M2X', accountId: 'acct_1001' });
    });

    it('matches deposit wallets case-insensitively', async () => {
      const res = await postSettlement(settlementEvent({ to: WALLET.toUpperCase().replace('0X', '0x') }));
      expect(res.status).toBe(200);
      expect(res.body.accountId).toBe('acct_1001');
    });

    it('holds events that have not reached finality', async () => {
      const res = await postSettlement(settlementEvent({ confirmations: 3 }));
      expect(res.status).toBe(202);
      expect(res.body.status).toBe('pending_confirmations');
      expect(store.accounts.get('acct_1001')!.balanceMicroUsdc).toBe(0);
    });

    it('rejects non-USDC tokens', async () => {
      const res = await postSettlement(settlementEvent({ token: 'USDT' }));
      expect(res.status).toBe(422);
      expect(store.credits).toHaveLength(0);
    });

    it('returns 404 for an unknown deposit wallet', async () => {
      const res = await postSettlement(settlementEvent({ to: '0x0000000000000000000000000000000000000001' }));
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
      const res = await postSettlement(settlementEvent(overrides));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    });
  });

  describe('settlement webhook signature', () => {
    function expectNoCredit() {
      expect(store.credits).toHaveLength(0);
      expect(store.accounts.get('acct_1001')!.balanceMicroUsdc).toBe(0);
    }

    it('rejects an event with no signature', async () => {
      const res = await postSettlement(settlementEvent(), null);
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_signature');
      expectNoCredit();
    });

    it('rejects an event with a wrong signature', async () => {
      const res = await postSettlement(settlementEvent(), 'ab'.repeat(32));
      expect(res.status).toBe(401);
      expectNoCredit();
    });

    it('rejects a malformed or truncated signature', async () => {
      const valid = computeSignature(Buffer.from(JSON.stringify(settlementEvent())), SECRET);
      for (const sig of ['not-hex', valid.slice(0, 32), `${valid}00`, '']) {
        const res = await postSettlement(settlementEvent(), sig);
        expect(res.status).toBe(401);
      }
      expectNoCredit();
    });

    it('rejects an event signed with a different secret', async () => {
      const body = settlementEvent();
      const res = await postSettlement(body, computeSignature(Buffer.from(JSON.stringify(body)), 'whsec_attacker'));
      expect(res.status).toBe(401);
      expectNoCredit();
    });

    it('rejects a valid signature for a different body', async () => {
      const signedFor = computeSignature(Buffer.from(JSON.stringify(settlementEvent())), SECRET);
      const res = await postSettlement(settlementEvent({ amount: '999999999999' }), signedFor);
      expect(res.status).toBe(401);
      expectNoCredit();
    });

    it('accepts a correctly signed event', async () => {
      const res = await postSettlement(settlementEvent());
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('credited');
      expect(store.credits).toHaveLength(1);
    });

    it('verifySignature fails closed on an empty secret or missing body', () => {
      const body = Buffer.from('{}');
      expect(verifySignature(body, computeSignature(body, ''), '')).toBe(false);
      expect(verifySignature(undefined, computeSignature(body, SECRET), SECRET)).toBe(false);
    });
  });

  describe('loadConfig', () => {
    it('refuses to start outside dev/test without SETTLEMENT_WEBHOOK_SECRET', () => {
      expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/SETTLEMENT_WEBHOOK_SECRET/);
      expect(() => loadConfig({})).toThrow(/SETTLEMENT_WEBHOOK_SECRET/);
      expect(() => loadConfig({ NODE_ENV: 'production', SETTLEMENT_WEBHOOK_SECRET: '' })).toThrow();
    });

    it('uses SETTLEMENT_WEBHOOK_SECRET when set', () => {
      expect(loadConfig({ NODE_ENV: 'production', SETTLEMENT_WEBHOOK_SECRET: 'whsec_real' }).webhookSecret).toBe('whsec_real');
    });

    it('allows the demo fallback secret in development and test', () => {
      expect(loadConfig({ NODE_ENV: 'development' }).webhookSecret).toBe('whsec_demo_local_only');
      expect(loadConfig({ NODE_ENV: 'test' }).webhookSecret).toBe('whsec_demo_local_only');
    });

    it('createApp rejects an empty webhook secret', () => {
      expect(() => createApp(createStore(), { webhookSecret: '', minConfirmations: 12 })).toThrow();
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
