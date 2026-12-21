import { createHash } from "node:crypto";

export type SplitMethod = "equal" | "exact" | "percentage" | "weighted";
export type Member = { id: string; name?: string };
export type ShareInput = { memberId: string; value?: number };
export type PayerInput = { memberId: string; amount: number };
export type Transfer = { from: string; to: string; amount: number };

// Financial columns use PostgreSQL `integer`, so values must fit signed int4.
export const MAX_MONEY_MINOR_UNITS = 2_147_483_647;

export function parseMoneyToMinorUnits(input: string | number): number {
  const raw = String(input).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error("Enter a non-negative amount with at most two decimal places.");
  const [units, fraction = ""] = raw.split(".");
  const cents = Number(units) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_MONEY_MINOR_UNITS) throw new Error("Amount must be greater than zero and no more than ₹21,474,836.47.");
  return cents;
}

export function parseNonNegativeMoneyToMinorUnits(input: string | number): number {
  const raw = String(input).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error("Enter an amount with at most two decimal places.");
  const [units, fraction = ""] = raw.split(".");
  const cents = Number(units) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_MONEY_MINOR_UNITS) throw new Error("Amount must be no more than ₹21,474,836.47.");
  return cents;
}

export function formatCurrency(minor: number, currency = "INR", locale = "en-IN"): string {
  if (!Number.isSafeInteger(minor)) throw new Error("Money must be an integer number of paise.");
  return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(minor / 100);
}

function distribute(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || weights.some((n) => !Number.isFinite(n) || n < 0)) throw new Error("Split values must be non-negative and sum to more than zero.");
  const exact = weights.map((w) => (total * w) / sum);
  const shares = exact.map(Math.floor);
  const remainder = total - shares.reduce((a, b) => a + b, 0);
  exact.map((n, i) => ({ i, fraction: n - shares[i] })).sort((a, b) => b.fraction - a.fraction || a.i - b.i).slice(0, remainder).forEach(({ i }) => shares[i]++);
  return shares;
}

export function calculateExpenseShares(total: number, participants: ShareInput[], method: SplitMethod): Record<string, number> {
  if (!Number.isSafeInteger(total) || total <= 0 || participants.length === 0) throw new Error("A positive total and at least one participant are required.");
  const ids = participants.map((p) => p.memberId);
  if (new Set(ids).size !== ids.length) throw new Error("Participants must be unique.");
  let shares: number[];
  if (method === "exact") {
    shares = participants.map((p) => p.value ?? -1);
    if (shares.some((n) => !Number.isSafeInteger(n) || n < 0) || shares.reduce((a, b) => a + b, 0) !== total) throw new Error("Exact shares must be non-negative integer paise and add up to the total.");
  } else if (method === "percentage") {
    const values = participants.map((p) => p.value ?? -1);
    if (values.some((n) => !Number.isFinite(n) || n < 0) || Math.abs(values.reduce((a, b) => a + b, 0) - 100) > 0.000001) throw new Error("Percentages must add up to 100.");
    shares = distribute(total, values);
  } else {
    const weights = method === "equal" ? participants.map(() => 1) : participants.map((p) => p.value ?? -1);
    shares = distribute(total, weights);
  }
  return Object.fromEntries(ids.map((id, i) => [id, shares[i]]));
}

export function calculateMemberNetBalances(expenses: { payers: PayerInput[]; shares: Record<string, number> }[], memberIds: string[] = []): Record<string, number> {
  const balances: Record<string, number> = Object.fromEntries(memberIds.map((id) => [id, 0]));
  for (const expense of expenses) {
    const paid = expense.payers.reduce((sum, p) => sum + p.amount, 0);
    const owed = Object.values(expense.shares).reduce((sum, n) => sum + n, 0);
    if (paid !== owed) throw new Error("Payer amounts and shares must reconcile.");
    for (const payer of expense.payers) balances[payer.memberId] = (balances[payer.memberId] ?? 0) + payer.amount;
    for (const [id, amount] of Object.entries(expense.shares)) balances[id] = (balances[id] ?? 0) - amount;
  }
  if (Object.values(balances).reduce((sum, n) => sum + n, 0) !== 0) throw new Error("Balances must conserve value.");
  return balances;
}

export function calculateSuggestedSettlements(input: Record<string, number>): Transfer[] {
  if (Object.values(input).some((n) => !Number.isSafeInteger(n)) || Object.values(input).reduce((a, b) => a + b, 0) !== 0) throw new Error("Balances must be integer paise and sum to zero.");
  const creditors = Object.entries(input).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => ({ id, left: n }));
  const debtors = Object.entries(input).filter(([, n]) => n < 0).sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => ({ id, left: -n }));
  const result: Transfer[] = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i].left, creditors[j].left);
    if (amount > 0) result.push({ from: debtors[i].id, to: creditors[j].id, amount });
    debtors[i].left -= amount; creditors[j].left -= amount;
    if (debtors[i].left === 0) i++;
    if (creditors[j].left === 0) j++;
  }
  return result;
}

export function applySettlementToBalances(balances: Record<string, number>, from: string, to: string, amount: number): Record<string, number> {
  if (from === to || !Number.isSafeInteger(amount) || amount <= 0 || (balances[from] ?? 0) + amount > 0 || (balances[to] ?? 0) - amount < 0) throw new Error("Settlement exceeds the outstanding obligation.");
  return { ...balances, [from]: (balances[from] ?? 0) + amount, [to]: (balances[to] ?? 0) - amount };
}

export function calculatePairwiseBalances(expenses: { payers: PayerInput[]; shares: Record<string, number> }[]): Transfer[] {
  const pairs: Record<string, number> = {};
  for (const expense of expenses) {
    const total = Object.values(expense.shares).reduce((a, b) => a + b, 0);
    if (expense.payers.reduce((a, p) => a + p.amount, 0) !== total) throw new Error("Payer amounts and shares must reconcile.");
    const debts = calculateSuggestedSettlements(calculateMemberNetBalances([expense]));
    for (const d of debts) pairs[`${d.from}\u0000${d.to}`] = (pairs[`${d.from}\u0000${d.to}`] ?? 0) + d.amount;
  }
  return Object.entries(pairs).map(([key, amount]) => { const [from, to] = key.split("\u0000"); return { from, to, amount }; });
}

export type PairwiseSettlement = {
  payerId: string;
  recipientId: string;
  amount: number;
  status: string;
  reversedAt?: Date | null;
};

function normalizeTransfers(transfers: Transfer[]): Transfer[] {
  const net = new Map<string, number>();
  for (const transfer of transfers) {
    if (transfer.from === transfer.to || !Number.isSafeInteger(transfer.amount) || transfer.amount <= 0) throw new Error("Pairwise obligations must be valid positive transfers.");
    const forward = JSON.stringify([transfer.from, transfer.to]);
    const reverse = JSON.stringify([transfer.to, transfer.from]);
    net.set(forward, (net.get(forward) ?? 0) + transfer.amount);
    net.set(reverse, net.get(reverse) ?? 0);
  }
  const result: Transfer[] = [];
  const seen = new Set<string>();
  for (const key of net.keys()) {
    if (seen.has(key)) continue;
    const [from, to] = JSON.parse(key) as [string, string];
    const reverse = JSON.stringify([to, from]);
    const difference = (net.get(key) ?? 0) - (net.get(reverse) ?? 0);
    if (difference > 0) result.push({ from, to, amount: difference });
    else if (difference < 0) result.push({ from: to, to: from, amount: -difference });
    seen.add(key);
    seen.add(reverse);
  }
  return result.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** Reconciles pair-specific obligations without collapsing unrelated creditors. */
export function calculatePairwiseLedger(
  expenses: { payers: PayerInput[]; shares: Record<string, number> }[],
  settlements: PairwiseSettlement[] = [],
  openingObligations: Transfer[] = [],
): Transfer[] {
  const base = normalizeTransfers([...calculatePairwiseBalances(expenses), ...openingObligations]);
  const remaining = new Map(base.map((row) => [JSON.stringify([row.from, row.to]), row.amount]));
  for (const settlement of settlements) {
    if (settlement.status !== "confirmed" || settlement.reversedAt) continue;
    if (settlement.payerId === settlement.recipientId || !Number.isSafeInteger(settlement.amount) || settlement.amount <= 0) throw new Error("Confirmed settlements must be valid positive pairwise payments.");
    const key = JSON.stringify([settlement.payerId, settlement.recipientId]);
    const open = remaining.get(key) ?? 0;
    if (settlement.amount > open) throw new Error("Confirmed settlements exceed the pairwise obligation.");
    remaining.set(key, open - settlement.amount);
  }
  return [...remaining].flatMap(([key, amount]) => {
    if (amount <= 0) return [];
    const [from, to] = JSON.parse(key) as [string, string];
    return [{ from, to, amount }];
  }).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** Pending payments reserve pair capacity but do not reduce the confirmed balance. */
export function getPairwisePaymentCapacity(
  obligations: Transfer[],
  settlements: PairwiseSettlement[],
  debtorId: string,
  creditorId: string,
): number {
  const obligation = obligations.find((row) => row.from === debtorId && row.to === creditorId)?.amount ?? 0;
  const reserved = settlements.filter((row) => row.payerId === debtorId && row.recipientId === creditorId && row.status === "pending" && !row.reversedAt)
    .reduce((sum, row) => sum + row.amount, 0);
  return Math.max(0, obligation - reserved);
}

export function assertPendingPairwisePaymentsFit(obligationsAfterConfirmed: Transfer[], settlements: PairwiseSettlement[]): void {
  const pending = new Map<string, number>();
  for (const row of settlements) {
    if (row.status !== "pending" || row.reversedAt) continue;
    const key = JSON.stringify([row.payerId, row.recipientId]);
    pending.set(key, (pending.get(key) ?? 0) + row.amount);
  }
  for (const [key, amount] of pending) {
    const [from, to] = JSON.parse(key) as [string, string];
    const available = obligationsAfterConfirmed.find((row) => row.from === from && row.to === to)?.amount ?? 0;
    if (amount > available) throw new Error("Pending payments exceed the pairwise obligation.");
  }
}

export function calculateBalancesFromPairwiseObligations(obligations: Transfer[], memberIds: string[] = []): Record<string, number> {
  const balances: Record<string, number> = Object.fromEntries(memberIds.map((id) => [id, 0]));
  for (const { from, to, amount } of obligations) {
    if (from === to || !Number.isSafeInteger(amount) || amount <= 0) throw new Error("Pairwise obligations must be valid positive transfers.");
    balances[from] = (balances[from] ?? 0) - amount;
    balances[to] = (balances[to] ?? 0) + amount;
  }
  if (Object.values(balances).reduce((sum, amount) => sum + amount, 0) !== 0) throw new Error("Pairwise balances must conserve value.");
  return balances;
}

export type LegacyOpeningSnapshotInput = {
  memberIds: string[];
  expenses: { id: string; payers: PayerInput[]; shares: Record<string, number> }[];
  settlements: { id: string; payerId: string; recipientId: string; amount: number; reversedAt?: Date | null }[];
};
export type LegacyOpeningSnapshot = {
  hash: string;
  memberBalances: Record<string, number>;
  obligations: Transfer[];
  sourceExpenseIds: string[];
  sourceSettlementIds: string[];
};

/** Converts a legacy group-net balance vector into an exact, reviewable opening pairwise vector. */
export function calculateLegacyOpeningSnapshot(input: LegacyOpeningSnapshotInput): LegacyOpeningSnapshot {
  const memberIds = [...new Set(input.memberIds)].sort((a, b) => a.localeCompare(b));
  const expenses = [...input.expenses].sort((a, b) => a.id.localeCompare(b.id));
  const settlements = [...input.settlements].sort((a, b) => a.id.localeCompare(b.id));
  const memberBalances = calculateBalancesAfterSettlements(expenses, settlements, memberIds);
  const obligations = calculateSuggestedSettlements(memberBalances);
  const reproduced = calculateBalancesFromPairwiseObligations(obligations, memberIds);
  if (memberIds.some((id) => reproduced[id] !== memberBalances[id])) throw new Error("Opening obligations do not reproduce legacy net balances.");
  const canonicalExpenses = expenses.map((row) => ({
    id: row.id,
    payers: [...row.payers].sort((a, b) => a.memberId.localeCompare(b.memberId)),
    shares: Object.fromEntries(Object.entries(row.shares).sort(([a], [b]) => a.localeCompare(b))),
  }));
  const canonicalSettlements = settlements.map((row) => ({ ...row, reversedAt: row.reversedAt?.toISOString() ?? null }));
  const payload = JSON.stringify({ memberIds, expenses: canonicalExpenses, settlements: canonicalSettlements });
  return {
    hash: createHash("sha256").update(payload).digest("hex"),
    memberBalances,
    obligations,
    sourceExpenseIds: expenses.map((row) => row.id),
    sourceSettlementIds: settlements.map((row) => row.id),
  };
}

export type RecordedSettlement = { payerId: string; recipientId: string; amount: number; reversedAt?: Date | null };

export function calculateBalancesAfterSettlements(
  expenses: { payers: PayerInput[]; shares: Record<string, number> }[],
  settlements: RecordedSettlement[],
  memberIds: string[] = [],
): Record<string, number> {
  const balances = calculateMemberNetBalances(expenses, memberIds);
  for (const settlement of settlements) {
    if (settlement.reversedAt) continue;
    const { payerId, recipientId, amount } = settlement;
    if (payerId === recipientId || !Number.isSafeInteger(amount) || amount <= 0) throw new Error("Recorded settlements must be valid positive transfers.");
    balances[payerId] = (balances[payerId] ?? 0) + amount;
    balances[recipientId] = (balances[recipientId] ?? 0) - amount;
  }
  if (Object.values(balances).reduce((sum, amount) => sum + amount, 0) !== 0) throw new Error("Balances must conserve value after settlements.");
  return balances;
}

