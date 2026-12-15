export interface Partner {
  id: string;
  name: string;
  apiKey: string;
  balanceCents: number;
  webhookUrl: string;
}

export interface Payout {
  id: string;
  partnerId: string;
  amountCents: number;
  destination: string;
  status: 'pending' | 'settled';
  createdAt: string;
}

export interface WebhookDelivery {
  partnerId: string;
  url: string;
  event: string;
  payload: unknown;
  queuedAt: string;
}

export interface PartnerStore {
  partners: Map<string, Partner>;
  payouts: Payout[];
  webhookOutbox: WebhookDelivery[];
}

export const SEED_PARTNERS: Partner[] = [
  {
    id: 'partner_acme',
    name: 'Acme Remittance Co.',
    apiKey: 'pk_test_acme_7f3c9a1e',
    balanceCents: 5_000_000,
    webhookUrl: 'https://hooks.acme.example/rain',
  },
  {
    id: 'partner_globex',
    name: 'Globex Payroll',
    apiKey: 'pk_test_globex_2b81d4f0',
    balanceCents: 25_000_000,
    webhookUrl: 'https://hooks.globex.example/rain',
  },
];

export function createStore(seed: Partner[] = SEED_PARTNERS): PartnerStore {
  return {
    partners: new Map(seed.map((p) => [p.id, { ...p }])),
    payouts: [],
    webhookOutbox: [],
  };
}

export function findPartnerByApiKey(store: PartnerStore, apiKey: string): Partner | undefined {
  for (const partner of store.partners.values()) {
    if (partner.apiKey === apiKey) return partner;
  }
  return undefined;
}
