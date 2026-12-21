import { describe, expect, it } from "vitest";
import { applySettlementToBalances, assertPendingPairwisePaymentsFit, calculateBalancesFromPairwiseObligations, calculateExpenseShares, calculateLegacyOpeningSnapshot, calculateMemberNetBalances, calculatePairwiseLedger, calculateSuggestedSettlements, getPairwisePaymentCapacity, MAX_MONEY_MINOR_UNITS, parseMoneyToMinorUnits, parseNonNegativeMoneyToMinorUnits } from "./finance";

describe("exact money allocation", () => {
  it("parses money without floating point rounding", () => expect(parseMoneyToMinorUnits("123.45")).toBe(12345));
  it("distributes remainders deterministically", () => expect(calculateExpenseShares(100, [{ memberId: "a" }, { memberId: "b" }, { memberId: "c" }], "equal")).toEqual({ a: 34, b: 33, c: 33 }));
  it("supports exact and percentage splits", () => {
    expect(calculateExpenseShares(1000, [{ memberId: "a", value: 400 }, { memberId: "b", value: 600 }], "exact")).toEqual({ a: 400, b: 600 });
    expect(calculateExpenseShares(101, [{ memberId: "a", value: 50 }, { memberId: "b", value: 50 }], "percentage")).toEqual({ a: 51, b: 50 });
  });
  it("rejects invalid totals", () => expect(() => calculateExpenseShares(100, [{ memberId: "a", value: 1 }], "exact")).toThrow());
  it("accepts the maximum PostgreSQL integer amount and rejects overflow", () => {
    expect(parseMoneyToMinorUnits("21474836.47")).toBe(MAX_MONEY_MINOR_UNITS);
    expect(() => parseMoneyToMinorUnits("21474836.48")).toThrow(/21,474,836\.47/);
    expect(() => parseNonNegativeMoneyToMinorUnits("21474836.48")).toThrow(/21,474,836\.47/);
    expect(() => parseMoneyToMinorUnits("0")).toThrow();
    expect(() => parseMoneyToMinorUnits("-0.01")).toThrow();
    expect(() => parseMoneyToMinorUnits("999999999999999999999999")).toThrow();
  });
});
describe("balances and settlement", () => {
  const expenses = [{ payers: [{ memberId: "a", amount: 90000 }], shares: { a: 30000, b: 30000, c: 30000 } }, { payers: [{ memberId: "b", amount: 30000 }], shares: { a: 10000, b: 10000, c: 10000 } }];
  it("reconciles net balances and simplifies debt", () => {
    const balances = calculateMemberNetBalances(expenses);
    expect(balances).toEqual({ a: 50000, b: -10000, c: -40000 });
    expect(calculateSuggestedSettlements(balances)).toEqual([{ from: "b", to: "a", amount: 10000 }, { from: "c", to: "a", amount: 40000 }]);
  });
  it("applies a partial payment", () => expect(applySettlementToBalances({ a: -1000, b: 1000 }, "a", "b", 400)).toEqual({ a: -600, b: 600 }));
});

describe("pairwise settlement lifecycle and legacy cutover", () => {
  const expense = { payers: [{ memberId: "creditor", amount: 10000 }], shares: { creditor: 5000, debtor: 5000 } };
  it("keeps pending, disputed, cancelled, and reversed payments out of confirmed balances", () => {
    const states = ["pending", "disputed", "cancelled", "reversed"];
    for (const status of states) expect(calculatePairwiseLedger([expense], [{ payerId: "debtor", recipientId: "creditor", amount: 2000, status }])).toEqual([{ from: "debtor", to: "creditor", amount: 5000 }]);
    expect(calculatePairwiseLedger([expense], [{ payerId: "debtor", recipientId: "creditor", amount: 2000, status: "confirmed" }])).toEqual([{ from: "debtor", to: "creditor", amount: 3000 }]);
    expect(calculatePairwiseLedger([expense], [{ payerId: "debtor", recipientId: "creditor", amount: 2000, status: "confirmed", reversedAt: new Date() }])).toEqual([{ from: "debtor", to: "creditor", amount: 5000 }]);
  });
  it("reserves pending amounts and rejects over-reservation", () => {
    const pending = [{ payerId: "debtor", recipientId: "creditor", amount: 3000, status: "pending" }];
    const open = [{ from: "debtor", to: "creditor", amount: 5000 }];
    expect(getPairwisePaymentCapacity(open, pending, "debtor", "creditor")).toBe(2000);
    expect(() => assertPendingPairwisePaymentsFit(open, [...pending, { ...pending[0], amount: 3000 }])).toThrow(/pending payments exceed/i);
    expect(() => calculatePairwiseLedger([expense], [{ payerId: "debtor", recipientId: "creditor", amount: 5001, status: "confirmed" }])).toThrow(/exceed the pairwise obligation/i);
  });
  it("builds a zero-sum legacy opening snapshot without counting its historical settlements after cutover", () => {
    const input = {
      memberIds: ["a", "b"],
      expenses: [{ id: "old-expense", payers: [{ memberId: "b", amount: 12000 }], shares: { a: 6000, b: 6000 } }],
      settlements: [
        { id: "old-payment-1", payerId: "a", recipientId: "b", amount: 2000 },
        { id: "old-payment-2", payerId: "a", recipientId: "b", amount: 4000 },
      ],
    };
    const snapshot = calculateLegacyOpeningSnapshot(input);
    expect(snapshot.memberBalances).toEqual({ a: 0, b: 0 });
    expect(snapshot.obligations).toEqual([]);
    expect(calculateBalancesFromPairwiseObligations(snapshot.obligations, input.memberIds)).toEqual(snapshot.memberBalances);
    expect(calculateLegacyOpeningSnapshot(input).hash).toBe(snapshot.hash);
  });
  it("reproduces a remaining legacy net as pairwise opening obligations exactly", () => {
    const snapshot = calculateLegacyOpeningSnapshot({
      memberIds: ["a", "b", "c"],
      expenses: [{ id: "legacy", payers: [{ memberId: "a", amount: 9000 }], shares: { a: 3000, b: 3000, c: 3000 } }],
      settlements: [],
    });
    expect(snapshot.memberBalances).toEqual({ a: 6000, b: -3000, c: -3000 });
    expect(snapshot.obligations).toHaveLength(2);
    expect(calculateBalancesFromPairwiseObligations(snapshot.obligations, ["a", "b", "c"])).toEqual(snapshot.memberBalances);
  });
});
