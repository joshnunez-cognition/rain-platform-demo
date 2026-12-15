export interface Account {
  id: string;
  balanceCents: number;
}

export interface Card {
  id: string;
  accountId: string;
  last4: string;
  status: 'active' | 'frozen';
  dailyLimitCents: number;
}

export interface LedgerEntry {
  id: string;
  accountId: string;
  cardId: string;
  authorizationId: string;
  amountCents: number;
  merchant: string;
  createdAt: string;
}

export interface CardStore {
  accounts: Map<string, Account>;
  cards: Map<string, Card>;
  ledger: LedgerEntry[];
}

export function createStore(): CardStore {
  return {
    accounts: new Map([
      ['acct_1001', { id: 'acct_1001', balanceCents: 1_000_000 }],
      ['acct_1002', { id: 'acct_1002', balanceCents: 50_000 }],
    ]),
    cards: new Map([
      ['card_4242', { id: 'card_4242', accountId: 'acct_1001', last4: '4242', status: 'active', dailyLimitCents: 100_000 }],
      ['card_0005', { id: 'card_0005', accountId: 'acct_1002', last4: '0005', status: 'frozen', dailyLimitCents: 100_000 }],
    ]),
    ledger: [],
  };
}
