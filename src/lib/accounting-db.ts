import { db } from "@/db";
import { expensePayers, expenses, expenseShares, groupAccountingCutovers, groupMembers, openingObligations, settlements } from "@/db/schema";
import { calculateLegacyOpeningSnapshot, calculatePairwiseLedger, type Transfer } from "@/lib/finance";
import { and, eq, inArray, isNull } from "drizzle-orm";

type QueryClient = Pick<typeof db, "select">;

export async function loadLegacyOpeningSnapshot(client: QueryClient, groupId: string) {
  const expenseRows = await client.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, groupId), isNull(expenses.deletedAt)));
  const expenseIds = expenseRows.map((row) => row.id);
  const payers = expenseIds.length ? await client.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, expenseIds)) : [];
  const shares = expenseIds.length ? await client.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, expenseIds)) : [];
  const settlementRows = await client.select({ id: settlements.id, payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, reversedAt: settlements.reversedAt }).from(settlements).where(eq(settlements.groupId, groupId));
  const memberRows = await client.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId));
  const memberIds = new Set(memberRows.map((row) => row.userId));
  for (const row of payers) memberIds.add(row.userId);
  for (const row of shares) memberIds.add(row.userId);
  for (const row of settlementRows) { memberIds.add(row.payerId); memberIds.add(row.recipientId); }
  return calculateLegacyOpeningSnapshot({
    memberIds: [...memberIds],
    expenses: expenseRows.map((expense) => ({
      id: expense.id,
      payers: payers.filter((row) => row.expenseId === expense.id).map((row) => ({ memberId: row.userId, amount: row.amount })),
      shares: Object.fromEntries(shares.filter((row) => row.expenseId === expense.id).map((row) => [row.userId, row.amount])),
    })),
    settlements: settlementRows,
  });
}

export async function loadPairwiseLedger(groupId: string, epoch: number) {
  const expenseRows = await db.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, groupId), eq(expenses.ledgerEpoch, epoch), isNull(expenses.deletedAt)));
  const ids = expenseRows.map((row) => row.id);
  const payers = ids.length ? await db.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, ids)) : [];
  const shares = ids.length ? await db.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, ids)) : [];
  const financialExpenses = expenseRows.map((expense) => ({
    payers: payers.filter((row) => row.expenseId === expense.id).map((row) => ({ memberId: row.userId, amount: row.amount })),
    shares: Object.fromEntries(shares.filter((row) => row.expenseId === expense.id).map((row) => [row.userId, row.amount])),
  }));
  const [cutover] = await db.select({ id: groupAccountingCutovers.id }).from(groupAccountingCutovers)
    .where(and(eq(groupAccountingCutovers.groupId, groupId), eq(groupAccountingCutovers.ledgerEpoch, epoch))).limit(1);
  const openingRows = cutover ? await db.select().from(openingObligations).where(eq(openingObligations.cutoverId, cutover.id)) : [];
  const opening: Transfer[] = openingRows.map((row) => ({ from: row.debtorId, to: row.creditorId, amount: row.amount }));
  const settlementRows = await db.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, status: settlements.status, reversedAt: settlements.reversedAt })
    .from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.ledgerEpoch, epoch)));
  const obligations = calculatePairwiseLedger(financialExpenses, settlementRows, opening);
  return { obligations, settlementRows };
}
