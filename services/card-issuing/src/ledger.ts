import { randomUUID } from 'crypto';
import { CardStore, LedgerEntry } from './store';

/** Simulates a round-trip to the ledger database. */
export function ioDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startOfUtcDay(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

export class Ledger {
  constructor(
    private readonly store: CardStore,
    private readonly latencyMs: number,
  ) {}

  async getDailySpend(cardId: string, now: Date = new Date()): Promise<number> {
    await ioDelay(this.latencyMs);
    const since = startOfUtcDay(now);
    return this.store.ledger
      .filter((e) => e.cardId === cardId && Date.parse(e.createdAt) >= since)
      .reduce((sum, e) => sum + e.amountCents, 0);
  }

  async getBalance(accountId: string): Promise<number> {
    await ioDelay(this.latencyMs);
    return this.store.accounts.get(accountId)?.balanceCents ?? 0;
  }

  async debit(entry: Omit<LedgerEntry, 'id' | 'createdAt'>): Promise<LedgerEntry> {
    await ioDelay(this.latencyMs);
    const account = this.store.accounts.get(entry.accountId);
    if (!account) throw new Error(`unknown account ${entry.accountId}`);
    account.balanceCents -= entry.amountCents;
    const row: LedgerEntry = { ...entry, id: `le_${randomUUID()}`, createdAt: new Date().toISOString() };
    this.store.ledger.push(row);
    return row;
  }
}
