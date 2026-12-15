# rain-platform-demo

A self-contained TypeScript monorepo that simulates a **stablecoin card-issuing platform**: customers fund
accounts with on-chain USDC, spend with issued cards, and B2B partners receive settlement payouts.

> **Warning: intentionally vulnerable.** This repository contains **three seeded security vulnerabilities** in
> money-moving code paths, for demo and training purposes only. The test suites pass on `main` and are designed
> *not* to catch them. See [`docs/SECURITY_FINDINGS.md`](docs/SECURITY_FINDINGS.md). Do not deploy this code or
> reuse it in production.

## Architecture

```
                       on-chain USDC transfer
   ┌──────────────┐   (relayer webhook)      ┌──────────────────────────┐
   │  Blockchain  │ ───────────────────────▶ │  services/chain-listener │  :4003
   │ (Base / ETH) │                          │  POST /v1/webhooks/      │
   └──────────────┘                          │       settlement         │
                                             │  credits USDC balances   │
                                             └────────────┬─────────────┘
                                                          │ funded balance
                                                          ▼
   ┌──────────────┐   real-time auth         ┌──────────────────────────┐
   │ Card network │ ───────────────────────▶ │  services/card-issuing   │  :4001
   │  / processor │   x-processor-token      │  POST /v1/cards/authorize│
   └──────────────┘                          │  daily limits, ledger    │
                                             │  debits                  │
                                             └──────────────────────────┘

   ┌──────────────┐   x-api-key              ┌──────────────────────────┐
   │   Partners   │ ───────────────────────▶ │ services/partner-gateway │  :4002
   │ (Acme,Globex)│ ◀─────────────────────── │  (legacy, acquired)      │
   └──────────────┘   webhook callbacks      │  POST /v1/partners/:id/  │
                                             │       payouts            │
                                             └──────────────────────────┘
```

**Money flow:** USDC arrives on-chain → `chain-listener` credits the customer's balance → `card-issuing` approves
card authorizations against daily limits and debits the ledger → `partner-gateway` pays out partner settlement
balances and notifies partners via webhook callbacks.

| Service | Port | Responsibility | Key endpoints |
|---------|------|----------------|---------------|
| `services/card-issuing` | 4001 | Card authorization, spending limits, ledger debits | `POST /v1/cards/authorize`, `GET /v1/cards/:cardId/spend` |
| `services/partner-gateway` | 4002 | Partner API keys, settlement payouts, webhook callbacks | `GET /v1/partners/me`, `GET /v1/partners/:partnerId/balance`, `POST /v1/partners/:partnerId/payouts` |
| `services/chain-listener` | 4003 | On-chain USDC settlement events → account credits | `POST /v1/webhooks/settlement`, `GET /v1/accounts/:accountId/balance` |

All state lives in in-memory `Map`s/arrays seeded in each service's `src/store.ts`; there is no database. Each
service exports `createApp(store, config)` so tests get an isolated store.

## Setup

Requires Node.js 18+.

```bash
npm install
```

Run a service locally:

```bash
npm run start:card-issuing
npm run start:partner-gateway
NODE_ENV=development npm run start:chain-listener
```

`chain-listener` refuses to start unless `SETTLEMENT_WEBHOOK_SECRET` is set; with `NODE_ENV=development` (or `test`)
it falls back to the demo secret `whsec_demo_local_only`. Relayer requests must carry `x-rain-signature`: the hex
HMAC-SHA256 of the raw request body keyed with that secret.

## Tests

```bash
npm test             # Jest + ts-jest + supertest across all three services
npm run typecheck    # tsc --noEmit
```

Run a single service: `npx jest --selectProjects partner-gateway` (or `npm test -w services/partner-gateway`).

## Seeded vulnerabilities

| ID | Severity | Service | Issue |
|----|----------|---------|-------|
| SEC-101 | Critical | partner-gateway | IDOR: any partner's API key can create payouts from another partner's balance |
| SEC-102 | Critical | chain-listener | Settlement webhook has no signature verification or replay protection |
| SEC-103 | High | card-issuing | Concurrent authorizations race past the daily spend limit (no lock / idempotency) |

Full tickets with reproduction steps and OCC audit impact: [`docs/SECURITY_FINDINGS.md`](docs/SECURITY_FINDINGS.md).
