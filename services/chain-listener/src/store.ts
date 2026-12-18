export interface Account {
  id: string;
  walletAddress: string;
  /** Balance in USDC base units (6 decimals). */
  balanceMicroUsdc: number;
}

export interface CreditEntry {
  eventId: string;
  txHash: string;
  accountId: string;
  amountMicroUsdc: number;
  creditedAt: string;
  latencyMs?: number;
}

interface SettlementReceipt {
  status: 'credited';
  accountId: string;
  balanceMicroUsdc: number;
}

export interface ChainStore {
  accounts: Map<string, Account>;
  credits: CreditEntry[];
  settlementReceipts: Map<string, SettlementReceipt>;
}

export const SEED_ACCOUNTS: Account[] = [
  {
    id: 'acct_1001',
    walletAddress: '0x8ba1f109551bd432803012645ac136ddd64dba72',
    balanceMicroUsdc: 0,
  },
  {
    id: 'acct_1002',
    walletAddress: '0xab5801a7d398351b8be11c439e05c5b3259aec9b',
    balanceMicroUsdc: 1_000_000_000,
  },
];

export function createStore(seed: Account[] = SEED_ACCOUNTS): ChainStore {
  return {
    accounts: new Map(seed.map((a) => [a.id, { ...a }])),
    credits: [],
    settlementReceipts: new Map(),
  };
}

export function findAccountByWallet(store: ChainStore, walletAddress: string): Account | undefined {
  const needle = walletAddress.toLowerCase();
  for (const account of store.accounts.values()) {
    if (account.walletAddress.toLowerCase() === needle) return account;
  }
  return undefined;
}
