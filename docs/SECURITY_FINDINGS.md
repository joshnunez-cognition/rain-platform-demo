# Security Findings — Rain Platform Demo

> **Demo repository.** These findings describe vulnerabilities that were seeded intentionally. The existing
> test suites pass on `main` and do **not** detect any of them.

Each ticket below is written in the format the red team files into Linear. SEC-101 is self-contained and can be
pasted verbatim into a Devin session.

| ID | Severity | Service | Endpoint | Class |
|----|----------|---------|----------|-------|
| [SEC-101](#sec-101--critical--idor-on-partner-payouts-lets-any-partner-debit-another-partners-balance) | Critical | `services/partner-gateway` | `POST /v1/partners/:partnerId/payouts` | IDOR / broken object-level authorization |
| [SEC-102](#sec-102--critical--settlement-webhook-accepts-unsigned-and-replayed-events) | Critical | `services/chain-listener` | `POST /v1/webhooks/settlement` | Missing signature verification + replay |
| [SEC-103](#sec-103--high--race-condition-in-card-authorization-bypasses-daily-spend-limit) | High | `services/card-issuing` | `POST /v1/cards/authorize` | TOCTOU race / missing idempotency |

### Running the services locally

```bash
npm install
npm run start:card-issuing      # :4001  (x-processor-token: proc_demo_local_only)
npm run start:partner-gateway   # :4002
npm run start:chain-listener    # :4003
```

---

## SEC-101 · Critical · IDOR on partner payouts lets any partner debit another partner's balance

**Severity:** Critical (CVSS 3.1 9.6 — `AV:N/AC:L/PR:L/UI:N/S:C/C:N/I:H/A:H`)
**Service:** `services/partner-gateway` (legacy service from the acquired partner-payments business)
**Affected endpoint:** `POST /v1/partners/:partnerId/payouts`
**Files:** `services/partner-gateway/src/app.ts`, `services/partner-gateway/src/auth.ts`

### Summary

The payouts endpoint authenticates the caller with the `x-api-key` header but never checks that the
authenticated partner owns the `:partnerId` in the URL. Any partner holding a valid API key can create a
settlement payout against **any other partner's** balance and send the funds to a destination they control.

### Root-cause hypothesis

`authenticatePartner` (in `src/auth.ts`) resolves the API key and sets `req.partner`. The payouts handler in
`src/app.ts` ignores `req.partner` and loads the account to debit with
`store.partners.get(req.params.partnerId)`. The sibling read endpoints (`GET .../balance`, `GET .../payouts`)
*do* compare `req.partner.id` to `req.params.partnerId`; the write path was missed when the acquired service was
ported.

### Reproduction

Acme's key (`pk_test_acme_7f3c9a1e`) debits Globex's balance:

```bash
# 1. Globex balance before (using Globex's own key): 25000000
curl -s localhost:4002/v1/partners/partner_globex/balance -H 'x-api-key: pk_test_globex_2b81d4f0'

# 2. Acme authenticates with ITS OWN key but targets partner_globex in the path
curl -s -X POST localhost:4002/v1/partners/partner_globex/payouts \
  -H 'x-api-key: pk_test_acme_7f3c9a1e' \
  -H 'content-type: application/json' \
  -d '{"amountCents": 2500000, "destination": "acct_ext_attacker"}'
# => 201 {"id":"po_…","partnerId":"partner_globex","amountCents":2500000,
#         "destination":"acct_ext_attacker","status":"pending","remainingBalanceCents":22500000}

# 3. Globex balance after: 22500000 — $25,000 moved out of Globex by Acme
curl -s localhost:4002/v1/partners/partner_globex/balance -H 'x-api-key: pk_test_globex_2b81d4f0'
```

The `payout.created` webhook is also delivered to **Globex's** callback URL, so the victim only learns about it
after the fact.

### Expected behavior

A request whose authenticated partner (`req.partner.id`) does not match `:partnerId` must be rejected with
`403 {"error":"forbidden"}` and must not change any balance, create a payout, or enqueue a webhook.

### Acceptance criteria

- [ ] `POST /v1/partners/:partnerId/payouts` returns `403` when `req.partner.id !== req.params.partnerId`, and the
      handler debits `req.partner` (the authenticated principal), never an object looked up from the URL alone.
- [ ] Ownership enforcement is centralized (e.g. a `requirePartnerOwnership` middleware applied to every
      `/v1/partners/:partnerId/*` route) so new routes can't regress.
- [ ] Regression tests in `services/partner-gateway/tests/` prove: cross-partner payout returns `403`; victim
      balance, `store.payouts`, and `store.webhookOutbox` are unchanged; same-partner payout still succeeds.
- [ ] All existing tests still pass (`npm test` from the repo root).

### OCC audit impact

Unauthorized movement of one partner's settlement funds by another partner is a direct failure to **safeguard
customer funds** and would be treated as an unsafe or unsound practice in an OCC examination. Because the payouts
are initiated under a legitimate, authenticated partner identity, transaction monitoring attributes them to the
wrong customer, undermining the **BSA/AML** program's ability to detect, investigate, and file SARs on suspicious
fund flows. The flaw sits in a service inherited through acquisition, so examiners will also evaluate it under
the interagency **Third-Party Risk Management** guidance (OCC Bulletin 2023-17): the bank partner is expected to
have performed due diligence and ongoing monitoring of the acquired platform's access controls before allowing it
to move funds. Expect a Matter Requiring Attention (MRA) covering access-control testing, customer reimbursement,
and a lookback over historical payouts for cross-partner activity.

---

## SEC-102 · Critical · Settlement webhook accepts unsigned and replayed events

**Severity:** Critical (CVSS 3.1 9.3 — `AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:H`)
**Service:** `services/chain-listener`
**Affected endpoint:** `POST /v1/webhooks/settlement`
**Files:** `services/chain-listener/src/app.ts`, `services/chain-listener/src/signature.ts`

### Summary

The settlement webhook credits customer USDC balances based purely on the JSON body. It does not authenticate the
sender (no HMAC check of `x-rain-signature`) and does not de-duplicate on `eventId` or `txHash`. Anyone who can
reach the endpoint can mint balance by forging a settlement event, and any legitimate event can be replayed to
credit the same on-chain transfer repeatedly.

### Root-cause hypothesis

- `verifySignature()` in `src/signature.ts` is a stub that unconditionally returns `true`, and the route handler
  never calls it anyway. The raw body is captured (`req.rawBody`) but unused.
- The handler appends to `store.credits` but never consults it (or any processed-event set) before crediting, so
  there is no idempotency on `eventId`/`txHash`.

### Reproduction

```bash
# Forged event — no signature header at all — credits acct_1001 with 1,000,000 USDC
curl -s -X POST localhost:4003/v1/webhooks/settlement \
  -H 'content-type: application/json' \
  -d '{"eventId":"evt_forged_1","txHash":"0x'"$(printf 'f%.0s' {1..64})"'","chain":"base","token":"USDC",
       "to":"0x8ba1f109551bd432803012645ac136ddd64dba72","amount":"1000000000000","confirmations":64}'
# => 200 {"status":"credited","accountId":"acct_1001","balanceMicroUsdc":1000000000000}

# Replay — send the identical event again; the balance is credited a second time
curl -s -X POST localhost:4003/v1/webhooks/settlement \
  -H 'content-type: application/json' \
  -d '{"eventId":"evt_forged_1","txHash":"0x'"$(printf 'f%.0s' {1..64})"'","chain":"base","token":"USDC",
       "to":"0x8ba1f109551bd432803012645ac136ddd64dba72","amount":"1000000000000","confirmations":64}'
# => 200 {"status":"credited","accountId":"acct_1001","balanceMicroUsdc":2000000000000}

curl -s localhost:4003/v1/accounts/acct_1001/balance
```

### Expected behavior

- Requests without a valid `x-rain-signature` (HMAC-SHA256 of the raw body with the shared
  `SETTLEMENT_WEBHOOK_SECRET`, compared in constant time) are rejected with `401` and credit nothing.
- An event whose `eventId` **or** `txHash` was already processed returns `200` with an idempotent
  `{"status":"duplicate"}` response and does not credit again.

### OCC audit impact

Crediting balances from unauthenticated messages means ledger balances are no longer backed by actual USDC
reserves, a fundamental failure to **safeguard customer funds** and to maintain accurate books and records.
Fabricated or duplicated deposits create fictitious funds that can be spent on cards or withdrawn, and because
they appear as legitimate on-chain settlements they evade **BSA/AML** monitoring of the true source of funds.
Examiners would also flag the absence of message authentication on a fund-movement integration with an external
relayer as a **third-party risk management** and operational-resilience deficiency, and would expect a
reconciliation of every historical credit against on-chain transfers.

---

## SEC-103 · High · Race condition in card authorization bypasses daily spend limit

**Severity:** High (CVSS 3.1 8.1 — `AV:N/AC:H/PR:L/UI:N/S:U/C:N/I:H/A:H`)
**Service:** `services/card-issuing`
**Affected endpoint:** `POST /v1/cards/authorize`
**Files:** `services/card-issuing/src/app.ts`, `services/card-issuing/src/ledger.ts`

### Summary

Authorization performs check-then-act on the card's daily spend and the account balance with several `await`s
between the check and the debit, and there is no lock or idempotency record keyed on the card or
`authorizationId`. N concurrent authorizations each read the same pre-debit spend, all pass the limit check, and
all debit. The same `authorizationId` can also be submitted repeatedly and is debited every time.

### Root-cause hypothesis

In `src/app.ts` the handler calls `await ledger.getDailySpend()` → `await ledger.getBalance()` → `await ioDelay()`
(fraud check) → `await ledger.debit()`. Other requests interleave at every `await`. There is no per-card mutex,
no atomic conditional debit, and no idempotency table keyed on `authorizationId`.

### Reproduction

Card `card_4242` has a $1,000.00 daily limit (`100000` cents). Ten concurrent $200 authorizations ($2,000 total)
are all approved:

```ts
// race.mts — run with: npx tsx race.mts  (card-issuing running on :4001)
const BASE = 'http://localhost:4001/v1/cards';
const headers = { 'content-type': 'application/json', 'x-processor-token': 'proc_demo_local_only' };

const results = await Promise.all(
  Array.from({ length: 10 }, (_, i) =>
    fetch(`${BASE}/authorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ authorizationId: `auth_race_${i}`, cardId: 'card_4242', amountCents: 20000, merchant: 'Gift Cards R Us' }),
    }).then((r) => r.json()),
  ),
);

console.log(results.map((r) => r.status));                                  // 10 x 'approved'
console.log(await (await fetch(`${BASE}/card_4242/spend`, { headers })).json()); // dailySpendCents: 200000 > 100000
```

Replay variant: reuse one `authorizationId` (e.g. `auth_race_0`) for all ten requests — each is debited.

### Expected behavior

- Concurrent authorizations for the same card are serialized (per-card mutex, or an atomic conditional debit), so
  total approved spend never exceeds `dailyLimitCents` and the balance never goes negative.
- `authorizationId` is an idempotency key: a repeated ID returns the original decision without a second debit.

### OCC audit impact

Spending and balance limits are core **customer-fund safeguarding** and credit-risk controls; a bypass lets a
cardholder (or an attacker with stolen card data) overdraw an account and exceed limits the program agreed to
with its bank partner, creating unplanned losses. Limits are also a compensating control in the **BSA/AML**
program — velocity and amount thresholds are used to contain fraud and structuring — so a bypass weakens
suspicious-activity detection. Because the card program runs on behalf of a sponsor bank, examiners will assess
this under **third-party risk management** expectations and will expect evidence of concurrency testing of
authorization controls and a lookback for authorizations that exceeded configured limits.
