"use server";

import { auth } from "@/auth";
import { db } from "@/db";
import { logDatabaseError } from "@/db/safe-error";
import { loadLegacyOpeningSnapshot } from "@/lib/accounting-db";
import {
  activityEvents,
  expensePayers,
  expenseRevisions,
  expenses,
  expenseShares,
  groupMembers,
  groupAccountingCutovers,
  groups,
  invitations,
  membershipEpisodes,
  membershipEvents,
  openingObligations,
  settlements,
  settlementEvents,
  users,
} from "@/db/schema";
import {
  applySettlementToBalances,
  assertPendingPairwisePaymentsFit,
  calculateBalancesAfterSettlements,
  calculateExpenseShares,
  calculateMemberNetBalances,
  calculatePairwiseLedger,
  getPairwisePaymentCapacity,
  parseMoneyToMinorUnits,
  parseNonNegativeMoneyToMinorUnits,
  formatCurrency,
  type SplitMethod,
} from "@/lib/finance";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { hash } from "bcryptjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

const signupSchema = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().email().max(254), password: z.string().min(8).max(100) });
const groupSchema = z.object({ name: z.string().trim().min(2).max(80), description: z.string().max(500).optional(), category: z.enum(["Trip", "Home", "Couple", "Event", "Other"]) });
const expenseBaseSchema = z.object({
  groupId: z.string().uuid(), description: z.string().trim().min(2).max(120), amount: z.string(),
  category: z.string().trim().min(1).max(40).default("Other"), splitMethod: z.enum(["equal", "exact", "percentage", "weighted"]),
});
type MemberRow = { userId: string };
type ParsedExpense = { description: string; total: number; category: string; method: SplitMethod; payers: { userId: string; amount: number }[]; shares: Record<string, number>; splitValues: Record<string, string | null> };
export type ActionState = { error: string | null };
class UserFacingError extends Error {}

function isRedirectSignal(error: unknown): boolean {
  return typeof error === "object" && error !== null && "digest" in error && typeof error.digest === "string" &&
    (error.digest.startsWith("NEXT_REDIRECT;") || error.digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;"));
}

async function withActionFeedback(action: (form: FormData) => Promise<void>, _previous: ActionState, form: FormData): Promise<ActionState> {
  try {
    await action(form);
    return { error: "The request could not be completed. Please try again." };
  } catch (error) {
    if (isRedirectSignal(error)) throw error;
    if (error instanceof UserFacingError) return { error: error.message };
    // Never pass driver/ORM error messages to logging: Drizzle includes SQL parameters.
    logDatabaseError("SplitMate action failed", error);
    throw new Error("The request could not be completed.");
  }
}

function uniqueFormIds(form: FormData, name: string): string[] {
  const values = form.getAll(name);
  if (values.some((value) => typeof value !== "string")) throw new UserFacingError(`Invalid ${name} values.`);
  const ids = values as string[];
  if (new Set(ids).size !== ids.length) throw new UserFacingError(`${name} values must be unique.`);
  return ids;
}

function parseExpenseForm(form: FormData, members: MemberRow[]): ParsedExpense {
  const base = expenseBaseSchema.safeParse({
    groupId: form.get("groupId"), description: form.get("description"), amount: form.get("amount"),
    category: form.get("category") || "Other", splitMethod: form.get("splitMethod") || "equal",
  });
  if (!base.success) throw new UserFacingError("Please provide a valid group, description, amount, and split method.");
  const memberIds = new Set(members.map((member) => member.userId));
  let total: number;
  try { total = parseMoneyToMinorUnits(base.data.amount); }
  catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "Enter a valid expense amount."); }
  const payerIds = uniqueFormIds(form, "payerIds");
  if (!payerIds.length || payerIds.some((id) => !memberIds.has(id))) throw new UserFacingError("Choose at least one current group member who paid.");
  const payers = payerIds.map((userId) => {
    const raw = form.get(`payerAmount_${userId}`);
    if (typeof raw !== "string") throw new UserFacingError("Invalid payer amount.");
    let amount: number;
    try { amount = raw.trim() === "" && payerIds.length === 1 ? total : parseMoneyToMinorUnits(raw); }
    catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "Enter a valid payer amount."); }
    return { userId, amount };
  });
  if (payers.reduce((sum, payer) => sum + payer.amount, 0) !== total) throw new UserFacingError("Payer contributions must add up to the expense total.");

  const participantIds = uniqueFormIds(form, "participantIds");
  if (!participantIds.length || participantIds.some((id) => !memberIds.has(id))) throw new UserFacingError("Choose at least one current group member to share the expense.");
  const splitValues: Record<string, string | null> = {};
  const splitInputs = participantIds.map((memberId) => {
    const raw = form.get(`shareValue_${memberId}`);
    if (base.data.splitMethod === "equal") { splitValues[memberId] = null; return { memberId }; }
    if (typeof raw !== "string" || raw.trim() === "") throw new UserFacingError("Fill in every selected member's split value.");
    if (base.data.splitMethod === "exact") {
      let value: number;
      try { value = parseNonNegativeMoneyToMinorUnits(raw); }
      catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "Enter a valid split value."); }
      splitValues[memberId] = raw.trim();
      return { memberId, value };
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000) throw new UserFacingError("Split values must be finite, non-negative numbers.");
    splitValues[memberId] = raw.trim();
    return { memberId, value };
  });
  let shares: Record<string, number>;
  try { shares = calculateExpenseShares(total, splitInputs, base.data.splitMethod); }
  catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "The split values are invalid."); }
  return { description: base.data.description, total, category: base.data.category, method: base.data.splitMethod, payers, shares, splitValues };
}

async function loadPairwiseLedgerFromTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], groupId: string, epoch: number) {
  const expenseRows = await tx.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, groupId), eq(expenses.ledgerEpoch, epoch), isNull(expenses.deletedAt)));
  const ids = expenseRows.map((row) => row.id);
  const payers = ids.length ? await tx.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, ids)) : [];
  const shares = ids.length ? await tx.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, ids)) : [];
  const financialExpenses = expenseRows.map((expense) => ({
    payers: payers.filter((row) => row.expenseId === expense.id).map((row) => ({ memberId: row.userId, amount: row.amount })),
    shares: Object.fromEntries(shares.filter((row) => row.expenseId === expense.id).map((row) => [row.userId, row.amount])),
  }));
  const [cutover] = await tx.select({ id: groupAccountingCutovers.id }).from(groupAccountingCutovers)
    .where(and(eq(groupAccountingCutovers.groupId, groupId), eq(groupAccountingCutovers.ledgerEpoch, epoch))).limit(1);
  const openingRows = cutover ? await tx.select().from(openingObligations).where(eq(openingObligations.cutoverId, cutover.id)) : [];
  const opening = openingRows.map((row) => ({ from: row.debtorId, to: row.creditorId, amount: row.amount }));
  const settlementRows = await tx.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, status: settlements.status, reversedAt: settlements.reversedAt })
    .from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.ledgerEpoch, epoch)));
  return { obligations: calculatePairwiseLedger(financialExpenses, settlementRows, opening), settlementRows };
}

async function assertExpenseChangeSafe(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  group: { id: string; accountingMode: string; ledgerEpoch: number },
  expenseId: string,
  next: { payers: { userId: string; amount: number }[]; shares: Record<string, number> } | null,
) {
  const [current] = await tx.select({ ledgerEpoch: expenses.ledgerEpoch }).from(expenses).where(eq(expenses.id, expenseId)).limit(1);
  if (!current) throw new UserFacingError("Expense not found.");
  if (group.accountingMode === "pairwise" && current.ledgerEpoch !== group.ledgerEpoch) {
    throw new UserFacingError("This expense is part of the accepted opening-balance history. Its payer and share amounts are locked; create a new correction expense after the cutover instead.");
  }
  const expenseRows = await tx.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, group.id), isNull(expenses.deletedAt), ...(group.accountingMode === "pairwise" ? [eq(expenses.ledgerEpoch, group.ledgerEpoch)] : [])));
  const ids = expenseRows.map((row) => row.id);
  const payerRows = ids.length ? await tx.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, ids)) : [];
  const shareRows = ids.length ? await tx.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, ids)) : [];
  const financialExpenses = expenseRows.map((row) => ({
    id: row.id,
    payers: payerRows.filter((item) => item.expenseId === row.id).map((item) => ({ userId: item.userId, amount: item.amount })),
    shares: Object.fromEntries(shareRows.filter((item) => item.expenseId === row.id).map((item) => [item.userId, item.amount])),
  }));
  if (!financialExpenses.some((row) => row.id === expenseId)) throw new UserFacingError("Expense is not in the active accounting period.");
  const beforeExpenses = financialExpenses.map((row) => ({ payers: row.payers.map(({ userId, amount }) => ({ memberId: userId, amount })), shares: row.shares }));
  const afterExpenses = financialExpenses.flatMap((row) => row.id === expenseId
    ? next ? [{ payers: next.payers.map(({ userId, amount }) => ({ memberId: userId, amount })), shares: next.shares }] : []
    : [{ payers: row.payers.map(({ userId, amount }) => ({ memberId: userId, amount })), shares: row.shares }]);
  if (group.accountingMode === "legacy") {
    const legacySettlements = await tx.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, reversedAt: settlements.reversedAt, status: settlements.status }).from(settlements).where(eq(settlements.groupId, group.id));
    const active = legacySettlements.filter((row) => row.status === "legacy" && !row.reversedAt);
    if (active.length) {
      const memberRows = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, group.id));
      const memberIds = [...new Set([...memberRows.map((row) => row.userId), ...payerRows.map((row) => row.userId), ...shareRows.map((row) => row.userId)])];
      const before = calculateMemberNetBalances(beforeExpenses, memberIds);
      const after = calculateMemberNetBalances(afterExpenses, memberIds);
      if (memberIds.some((memberId) => before[memberId] !== after[memberId])) throw new UserFacingError("This change would alter balances in a group with recorded payments. Reverse or reconcile the payment with the participants first; no payment has been changed.");
    }
    return;
  }
  const activePairSettlements = await tx.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, status: settlements.status, reversedAt: settlements.reversedAt })
    .from(settlements).where(and(eq(settlements.groupId, group.id), eq(settlements.ledgerEpoch, group.ledgerEpoch)));
  const affectedPairs = new Set(activePairSettlements.filter((row) => !row.reversedAt && (row.status === "confirmed" || row.status === "pending"))
    .map((row) => JSON.stringify([row.payerId, row.recipientId])));
  if (!affectedPairs.size) return;
  const [cutover] = await tx.select({ id: groupAccountingCutovers.id }).from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, group.id)).limit(1);
  const openingRows = cutover ? await tx.select().from(openingObligations).where(eq(openingObligations.cutoverId, cutover.id)) : [];
  const opening = openingRows.map((row) => ({ from: row.debtorId, to: row.creditorId, amount: row.amount }));
  const before = calculatePairwiseLedger(beforeExpenses, [], opening);
  const after = calculatePairwiseLedger(afterExpenses, [], opening);
  const amountFor = (rows: { from: string; to: string; amount: number }[], key: string) => rows.find((row) => JSON.stringify([row.from, row.to]) === key)?.amount ?? 0;
  for (const key of affectedPairs) if (amountFor(before, key) !== amountFor(after, key)) throw new UserFacingError("This change would alter a pairwise obligation with a pending or confirmed payment. Resolve or reverse that payment first; no payment has been changed.");
}

async function requireHistoricalGroupMember(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], groupId: string, userId: string) {
  const [membership] = await tx.select({ userId: groupMembers.userId }).from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId))).limit(1);
  if (!membership) throw new UserFacingError("This payment is restricted to group members and former members.");
}

export async function signUpAction(form: FormData) {
  const parsed = signupSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) redirect("/signup?error=invalid");
  const email = parsed.data.email.trim().toLowerCase();
  const id = randomUUID();
  const [created] = await db.insert(users).values({ id, name: parsed.data.name, email, passwordHash: await hash(parsed.data.password, 12) })
    .onConflictDoNothing({ target: users.email }).returning({ id: users.id });
  if (!created) throw new UserFacingError("An account already uses that email.");
  redirect("/login?created=1");
}

export async function createGroupAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const parsed = groupSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) throw new UserFacingError("Please provide a valid group name and category.");
  const id = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(groups).values({ id, name: parsed.data.name, description: parsed.data.description || null, category: parsed.data.category, createdBy: session.user.id, accountingMode: "pairwise", ledgerEpoch: 1 });
    await tx.insert(groupMembers).values({ groupId: id, userId: session.user.id, role: "admin" });
    await tx.insert(membershipEpisodes).values({ id: randomUUID(), groupId: id, userId: session.user.id, role: "admin", joinedAt: new Date() });
    await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: id, userId: session.user.id, actorId: session.user.id, event: "joined", newRole: "admin", reason: "group_created" });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: id, actorId: session.user.id, type: "group.created", entityId: id, summary: `Created ${parsed.data.name}` });
  });
  revalidatePath("/");
  revalidatePath("/groups");
  redirect(`/groups/${id}`);
}

export async function createExpenseAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const rawRequestKey = z.string().uuid().safeParse(form.get("requestKey"));
  if (!rawRequestKey.success) throw new UserFacingError("Refresh the form and try again.");
  const base = expenseBaseSchema.safeParse({ groupId: form.get("groupId"), description: form.get("description"), amount: form.get("amount"), category: form.get("category") || "Other", splitMethod: form.get("splitMethod") || "equal" });
  if (!base.success) throw new UserFacingError("Please provide a valid expense.");
  const preflightMembers = await db.select({ userId: groupMembers.userId }).from(groupMembers).where(and(eq(groupMembers.groupId, base.data.groupId), isNull(groupMembers.leftAt)));
  if (!preflightMembers.some((member) => member.userId === session.user.id)) throw new UserFacingError("You are not a member of this group.");
  parseExpenseForm(form, preflightMembers);
  const id = randomUUID();
  const inserted = await db.transaction(async (tx) => {
    const [lockedGroup] = await tx.select({ id: groups.id, currency: groups.currency, archived: groups.archived, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch }).from(groups).where(eq(groups.id, base.data.groupId)).for("update").limit(1);
    if (!lockedGroup) throw new UserFacingError("Group not found.");
    if (lockedGroup.archived) throw new UserFacingError("Archived groups do not allow new expenses.");
    const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(eq(groupMembers.groupId, base.data.groupId), isNull(groupMembers.leftAt)));
    if (!members.some((member) => member.userId === session.user.id)) throw new UserFacingError("You are not an active member of this group.");
    const parsed = parseExpenseForm(form, members);
    const [expense] = await tx.insert(expenses).values({
      id, requestKey: rawRequestKey.data, groupId: base.data.groupId, description: parsed.description, amount: parsed.total,
      currency: lockedGroup.currency, category: parsed.category, createdBy: session.user.id, ledgerEpoch: lockedGroup.ledgerEpoch,
    }).onConflictDoNothing({ target: expenses.requestKey }).returning({ id: expenses.id });
    if (!expense) return false;
    await tx.insert(expensePayers).values(parsed.payers.map((payer) => ({ expenseId: id, ...payer })));
    await tx.insert(expenseShares).values(Object.entries(parsed.shares).map(([userId, amount]) => ({ expenseId: id, userId, amount, method: parsed.method, value: parsed.splitValues[userId] })));
    if (lockedGroup.accountingMode === "pairwise") {
      const ledger = await loadPairwiseLedgerFromTransaction(tx, base.data.groupId, lockedGroup.ledgerEpoch);
      try { assertPendingPairwisePaymentsFit(ledger.obligations, ledger.settlementRows); }
      catch { throw new UserFacingError("This expense would reduce an obligation below a pending payment. Resolve the pending payment before adding this expense."); }
    }
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: base.data.groupId, actorId: session.user.id, type: "expense.created", entityId: id, summary: `Added ${parsed.description}` });
    return true;
  });
  revalidatePath("/");
  revalidatePath(`/groups/${base.data.groupId}`);
  revalidatePath("/expenses");
  redirect(`/groups/${base.data.groupId}${inserted ? "" : "?duplicate=1"}`);
}

export async function editExpenseAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const expenseId = z.string().uuid().safeParse(form.get("expenseId"));
  const groupId = z.string().uuid().safeParse(form.get("groupId"));
  if (!expenseId.success || !groupId.success) throw new UserFacingError("Invalid expense.");
  await db.transaction(async (tx) => {
    const [lockedGroup] = await tx.select({ id: groups.id, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch }).from(groups).where(eq(groups.id, groupId.data)).for("update").limit(1);
    if (!lockedGroup) throw new UserFacingError("Group not found.");
    const [locked] = await tx.select().from(expenses).where(and(eq(expenses.id, expenseId.data), isNull(expenses.deletedAt))).for("update").limit(1);
    if (!locked) throw new UserFacingError("Expense has already been deleted.");
    if (locked.groupId !== groupId.data) throw new UserFacingError("Expense not found.");
    const oldPayers = await tx.select({ userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(eq(expensePayers.expenseId, expenseId.data));
    const oldShares = await tx.select({ userId: expenseShares.userId, amount: expenseShares.amount, method: expenseShares.method, value: expenseShares.value }).from(expenseShares).where(eq(expenseShares.expenseId, expenseId.data));
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, lockedGroup.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (!membership || (locked.createdBy !== session.user.id && membership.role !== "admin")) throw new UserFacingError("Only the expense creator or a group admin can edit this expense.");
    const currentMembers = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(eq(groupMembers.groupId, groupId.data), isNull(groupMembers.leftAt)));
    const historicalIds = [...new Set([...oldPayers.map((row) => row.userId), ...oldShares.map((row) => row.userId)])];
    const members = [...new Set([...currentMembers.map((row) => row.userId), ...historicalIds])].map((userId) => ({ userId }));
    const parsed = parseExpenseForm(form, members);
    const nextPayers = parsed.payers.map((row) => ({ userId: row.userId, amount: row.amount }));
    const nextShares = parsed.shares;
    const isFinancialChange = locked.amount !== parsed.total || oldPayers.length !== nextPayers.length || oldPayers.some((row) => nextPayers.find((nextRow) => nextRow.userId === row.userId)?.amount !== row.amount) ||
      oldShares.length !== Object.keys(nextShares).length || oldShares.some((row) => nextShares[row.userId] !== row.amount);
    if (isFinancialChange) await assertExpenseChangeSafe(tx, lockedGroup, expenseId.data, { payers: nextPayers, shares: nextShares });
    await tx.insert(expenseRevisions).values({ id: randomUUID(), expenseId: expenseId.data, changedBy: session.user.id, previousVersion: {
      description: locked.description, amount: locked.amount, category: locked.category, currency: locked.currency, paidAt: locked.paidAt,
      payers: oldPayers, shares: oldShares,
    } });
    await tx.update(expenses).set({ description: parsed.description, amount: parsed.total, category: parsed.category }).where(eq(expenses.id, expenseId.data));
    await tx.delete(expensePayers).where(eq(expensePayers.expenseId, expenseId.data));
    await tx.delete(expenseShares).where(eq(expenseShares.expenseId, expenseId.data));
    await tx.insert(expensePayers).values(parsed.payers.map((payer) => ({ expenseId: expenseId.data, ...payer })));
    await tx.insert(expenseShares).values(Object.entries(parsed.shares).map(([userId, amount]) => ({ expenseId: expenseId.data, userId, amount, method: parsed.method, value: parsed.splitValues[userId] })));
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: groupId.data, actorId: session.user.id, type: "expense.edited", entityId: expenseId.data, summary: `Updated ${parsed.description}` });
  });
  revalidatePath("/"); revalidatePath("/expenses"); revalidatePath(`/expenses/${expenseId.data}`); revalidatePath(`/groups/${groupId.data}`);
  redirect(`/expenses/${expenseId.data}`);
}

export async function deleteExpenseAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const id = z.string().uuid().safeParse(form.get("expenseId"));
  if (!id.success) throw new UserFacingError("Invalid expense.");
  await db.transaction(async (tx) => {
    const [initial] = await tx.select({ groupId: expenses.groupId }).from(expenses).where(and(eq(expenses.id, id.data), isNull(expenses.deletedAt))).limit(1);
    if (!initial) throw new UserFacingError("Expense not found.");
    const [lockedGroup] = await tx.select({ id: groups.id, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch }).from(groups).where(eq(groups.id, initial.groupId)).for("update").limit(1);
    if (!lockedGroup) throw new UserFacingError("Group not found.");
    const [expense] = await tx.select().from(expenses).where(and(eq(expenses.id, id.data), isNull(expenses.deletedAt))).for("update").limit(1);
    if (!expense) throw new UserFacingError("Expense not found.");
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, expense.groupId), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (!membership || (expense.createdBy !== session.user.id && membership.role !== "admin")) throw new UserFacingError("Only the expense creator or a group admin can delete this expense.");
    const oldPayers = await tx.select({ userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(eq(expensePayers.expenseId, expense.id));
    const oldShares = await tx.select({ userId: expenseShares.userId, amount: expenseShares.amount, method: expenseShares.method, value: expenseShares.value }).from(expenseShares).where(eq(expenseShares.expenseId, expense.id));
    await assertExpenseChangeSafe(tx, lockedGroup, expense.id, null);
    await tx.insert(expenseRevisions).values({ id: randomUUID(), expenseId: expense.id, changedBy: session.user.id, previousVersion: {
      action: "deleted", description: expense.description, amount: expense.amount, category: expense.category, currency: expense.currency,
      paidAt: expense.paidAt, payers: oldPayers, shares: oldShares,
    } });
    await tx.update(expenses).set({ deletedAt: new Date() }).where(eq(expenses.id, expense.id));
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: expense.groupId, actorId: session.user.id, type: "expense.deleted", entityId: expense.id, summary: `Deleted ${expense.description}` });
  });
  revalidatePath("/"); revalidatePath("/expenses"); revalidatePath(`/groups/${(await db.select({ groupId: expenses.groupId }).from(expenses).where(eq(expenses.id, id.data)).limit(1))[0]?.groupId}`);
  redirect("/expenses");
}

export async function createSettlementAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({
    groupId: z.string().uuid(), recipientId: z.string().uuid(), amount: z.string(), requestKey: z.string().uuid(),
    method: z.enum(["cash", "upi", "bank", "card", "other"]), reference: z.string().max(120).optional(), note: z.string().max(500).optional(),
  }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Please provide a valid settlement.");
  const groupId = input.data.groupId;
  const payerId = session.user.id;
  if (payerId === input.data.recipientId) throw new UserFacingError("Choose a different recipient.");
  let amount: number;
  try { amount = parseMoneyToMinorUnits(input.data.amount); }
  catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "Enter a valid settlement amount."); }
  const settlementId = randomUUID();
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, currency: groups.currency, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch }).from(groups).where(eq(groups.id, groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    await requireHistoricalGroupMember(tx, groupId, payerId);
    await requireHistoricalGroupMember(tx, groupId, input.data.recipientId);
    const [sameKey] = await tx.select().from(settlements).where(eq(settlements.requestKey, input.data.requestKey)).limit(1);
    if (sameKey) {
      if (sameKey.groupId !== groupId || sameKey.payerId !== payerId || sameKey.recipientId !== input.data.recipientId || sameKey.amount !== amount) throw new UserFacingError("This request key was already used for a different payment.");
      return;
    }
    const memberships = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId));
    let status: "legacy" | "pending" = "legacy";
    if (group.accountingMode === "pairwise") {
      const ledger = await loadPairwiseLedgerFromTransaction(tx, groupId, group.ledgerEpoch);
      const capacity = getPairwisePaymentCapacity(ledger.obligations, ledger.settlementRows, payerId, input.data.recipientId);
      if (amount > capacity) throw new UserFacingError("The payment exceeds the remaining pairwise obligation, including pending payments.");
      status = "pending";
    } else {
      const expenseRows = await tx.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, groupId), isNull(expenses.deletedAt)));
      const ids = expenseRows.map((row) => row.id);
      const payerRows = ids.length ? await tx.select({ expenseId: expensePayers.expenseId, memberId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, ids)) : [];
      const shareRows = ids.length ? await tx.select({ expenseId: expenseShares.expenseId, memberId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, ids)) : [];
      const settlementRows = await tx.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, reversedAt: settlements.reversedAt }).from(settlements).where(eq(settlements.groupId, groupId));
      const financialExpenses = ids.map((expenseId) => ({
        payers: payerRows.filter((row) => row.expenseId === expenseId).map((row) => ({ memberId: row.memberId, amount: row.amount })),
        shares: Object.fromEntries(shareRows.filter((row) => row.expenseId === expenseId).map((row) => [row.memberId, row.amount])),
      }));
      const balances = calculateBalancesAfterSettlements(financialExpenses, settlementRows, memberships.map((member) => member.userId));
      try { applySettlementToBalances(balances, payerId, input.data.recipientId, amount); }
      catch (error) { throw new UserFacingError(error instanceof Error ? error.message : "The payment exceeds the current outstanding balance."); }
    }
    const [created] = await tx.insert(settlements).values({
      id: settlementId, requestKey: input.data.requestKey, groupId, payerId, recipientId: input.data.recipientId, createdBy: payerId,
      amount, method: input.data.method, reference: input.data.reference || null, note: input.data.note || null, status, ledgerEpoch: group.ledgerEpoch,
    }).onConflictDoNothing({ target: settlements.requestKey }).returning({ id: settlements.id });
    if (!created) return;
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId, actorId: payerId, type: status === "pending" ? "settlement.pending" : "settlement.created", entityId: settlementId, summary: status === "pending" ? `Proposed a ${formatCurrency(amount, group.currency)} payment; awaiting recipient confirmation` : `Recorded a ${formatCurrency(amount, group.currency)} legacy group payment` });
    if (status !== "legacy") await tx.insert(settlementEvents).values({ id: randomUUID(), settlementId, actorId: payerId, fromStatus: "pending", toStatus: "pending", note: "Payment proposed", requestKey: randomUUID() });
  });
  revalidatePath("/"); revalidatePath(`/groups/${groupId}`); redirect(`/groups/${groupId}`);
}

export async function acceptAccountingCutoverAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid(), snapshotHash: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("The proposed opening balance snapshot is invalid. Refresh and review it again.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch, currency: groups.currency })
      .from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    if (group.accountingMode === "pairwise") {
      const [existing] = await tx.select({ id: groupAccountingCutovers.id }).from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, group.id)).limit(1);
      if (existing) return;
      throw new UserFacingError("This group is already using pairwise accounting.");
    }
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers)
      .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (membership?.role !== "admin") throw new UserFacingError("Only an active group admin can accept the opening balances.");
    const snapshot = await loadLegacyOpeningSnapshot(tx, group.id);
    if (snapshot.hash !== input.data.snapshotHash) throw new UserFacingError("The group ledger changed. Review the refreshed opening balances before accepting.");
    const nextEpoch = group.ledgerEpoch + 1;
    const cutoverId = randomUUID();
    await tx.insert(groupAccountingCutovers).values({
      id: cutoverId, groupId: group.id, ledgerEpoch: nextEpoch, acceptedBy: session.user.id, snapshotHash: snapshot.hash,
      acceptedBalances: { memberBalances: snapshot.memberBalances, obligations: snapshot.obligations },
      sourceReference: { expenseIds: snapshot.sourceExpenseIds, settlementIds: snapshot.sourceSettlementIds },
    });
    if (snapshot.obligations.length) await tx.insert(openingObligations).values(snapshot.obligations.map((row) => ({
      id: randomUUID(), cutoverId, debtorId: row.from, creditorId: row.to, amount: row.amount,
    })));
    await tx.update(groups).set({ accountingMode: "pairwise", ledgerEpoch: nextEpoch }).where(eq(groups.id, group.id));
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "accounting.cutover", entityId: cutoverId, summary: `Accepted opening balances for ${group.currency} pairwise accounting` });
  });
  revalidatePath(`/groups/${input.data.groupId}`);
  redirect(`/groups/${input.data.groupId}`);
}

async function transitionSettlement(form: FormData, target: "confirmed" | "disputed" | "cancelled" | "reversed") {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ settlementId: z.string().uuid(), requestKey: z.string().uuid(), note: z.string().trim().max(500).optional() }).safeParse(Object.fromEntries(form));
  if (!input.success || (target === "reversed" && !input.data.note?.trim())) throw new UserFacingError("A valid settlement action and correction reason are required.");
  const [initial] = await db.select({ groupId: settlements.groupId }).from(settlements).where(eq(settlements.id, input.data.settlementId)).limit(1);
  if (!initial) throw new UserFacingError("Settlement not found.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, initial.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [settlement] = await tx.select().from(settlements).where(eq(settlements.id, input.data.settlementId)).for("update").limit(1);
    if (!settlement) throw new UserFacingError("Settlement not found.");
    const [priorEvent] = await tx.select().from(settlementEvents).where(eq(settlementEvents.requestKey, input.data.requestKey)).limit(1);
    if (priorEvent) {
      if (priorEvent.settlementId !== settlement.id || priorEvent.actorId !== session.user.id || priorEvent.toStatus !== target) throw new UserFacingError("This request key was already used for another settlement action.");
      return;
    }
    await requireHistoricalGroupMember(tx, settlement.groupId, session.user.id);
    const [activeMembership] = await tx.select({ role: groupMembers.role }).from(groupMembers)
      .where(and(eq(groupMembers.groupId, settlement.groupId), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (settlement.status === target) return;
    if (target === "confirmed" || target === "disputed") {
      if (settlement.status !== "pending" || settlement.recipientId !== session.user.id) throw new UserFacingError("Only the recipient can confirm or dispute a pending payment.");
    } else if (target === "cancelled") {
      if (settlement.status !== "pending" || settlement.payerId !== session.user.id) throw new UserFacingError("Only the payer can cancel a pending payment.");
    } else {
      if (settlement.status !== "confirmed" || (settlement.payerId !== session.user.id && settlement.recipientId !== session.user.id && activeMembership?.role !== "admin")) throw new UserFacingError("Only a payment participant or an active group admin can reverse a confirmed payment.");
    }
    const fromStatus = settlement.status;
    const now = new Date();
    await tx.update(settlements).set({
      status: target,
      ...(target === "confirmed" ? { settledAt: now } : {}),
      ...(target === "reversed" ? { reversedAt: now, reversedBy: session.user.id, reversalNote: input.data.note!.trim() } : {}),
    }).where(eq(settlements.id, settlement.id));
    await tx.insert(settlementEvents).values({ id: randomUUID(), settlementId: settlement.id, actorId: session.user.id, fromStatus, toStatus: target, note: input.data.note?.trim() || null, requestKey: input.data.requestKey });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: settlement.groupId, actorId: session.user.id, type: `settlement.${target}`, entityId: settlement.id, summary: target === "confirmed" ? "Recipient confirmed a payment" : target === "disputed" ? "Recipient disputed a payment" : target === "cancelled" ? "Payer cancelled a pending payment" : "Reversed a confirmed payment with a correction reason" });
  });
  revalidatePath(`/groups/${initial.groupId}`);
  redirect(`/groups/${initial.groupId}`);
}

export async function confirmSettlementAction(form: FormData) { return transitionSettlement(form, "confirmed"); }
export async function disputeSettlementAction(form: FormData) { return transitionSettlement(form, "disputed"); }
export async function cancelSettlementAction(form: FormData) { return transitionSettlement(form, "cancelled"); }
export async function reverseConfirmedSettlementAction(form: FormData) { return transitionSettlement(form, "reversed"); }

export async function reverseSettlementAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ settlementId: z.string().uuid(), note: z.string().max(500).optional() }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Invalid settlement correction.");
  const [initial] = await db.select({ groupId: settlements.groupId }).from(settlements).where(eq(settlements.id, input.data.settlementId)).limit(1);
  if (!initial) throw new UserFacingError("Settlement not found.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, initial.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [settlement] = await tx.select().from(settlements).where(eq(settlements.id, input.data.settlementId)).for("update").limit(1);
    if (!settlement) throw new UserFacingError("Settlement not found.");
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, settlement.groupId), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    const isParticipant = settlement.payerId === session.user.id || settlement.recipientId === session.user.id;
    if (settlement.reversedAt || settlement.status === "reversed") return;
    if (settlement.status === "pending") throw new UserFacingError("Pending payments must be cancelled by the payer or disputed by the recipient.");
    if (settlement.status === "confirmed" && !isParticipant && membership?.role !== "admin") throw new UserFacingError("Only a payment participant or an active group admin can reverse a confirmed payment.");
    if (settlement.status === "legacy" && settlement.payerId !== session.user.id && membership?.role !== "admin") throw new UserFacingError("Only the payer or an active group admin can reverse this legacy payment.");
    if (settlement.status !== "legacy" && settlement.status !== "confirmed") throw new UserFacingError("Only a legacy or confirmed settlement can be reversed.");
    const now = new Date();
    await tx.update(settlements).set({ status: "reversed", reversedAt: now, reversedBy: session.user.id, reversalNote: input.data.note?.trim() || null }).where(eq(settlements.id, settlement.id));
    await tx.insert(settlementEvents).values({ id: randomUUID(), settlementId: settlement.id, actorId: session.user.id, fromStatus: settlement.status, toStatus: "reversed", note: input.data.note?.trim() || null, requestKey: randomUUID() });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: settlement.groupId, actorId: session.user.id, type: "settlement.reversed", entityId: settlement.id, summary: "Reversed a settlement with an audit record" });
  });
  revalidatePath("/"); revalidatePath("/groups");
  redirect("/groups");
}

export async function createInvitationAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid(), email: z.union([z.string().email().max(254), z.literal("")]).optional() }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Enter a valid email or leave it blank for an open link.");
  const token = randomBytes(32).toString("base64url");
  const id = randomUUID();
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, archived: groups.archived }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    if (group.archived) throw new UserFacingError("Archived groups do not allow new invitations.");
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (membership?.role !== "admin") throw new UserFacingError("Only an active group admin can create invitations.");
    await tx.insert(invitations).values({ id, groupId: input.data.groupId, createdBy: session.user.id, email: input.data.email?.toLowerCase() || null, tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "invitation.created", entityId: id, summary: "Created an invitation" });
  });
  const baseUrl = process.env.AUTH_URL || "http://localhost:3000";
  const inviteUrl = new URL(`/invite/${token}`, baseUrl).toString();
  revalidatePath(`/groups/${input.data.groupId}`);
  redirect(`/groups/${input.data.groupId}?invite=${encodeURIComponent(inviteUrl)}`);
}

export async function revokeInvitationAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const id = z.string().uuid().safeParse(form.get("invitationId"));
  if (!id.success) throw new UserFacingError("Invalid invitation.");
  await db.transaction(async (tx) => {
    const [invite] = await tx.select().from(invitations).where(eq(invitations.id, id.data)).for("update").limit(1);
    if (!invite) throw new UserFacingError("Invitation not found.");
    const [membership] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, invite.groupId), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (!membership || membership.role !== "admin") throw new UserFacingError("Only a group admin can revoke invitations.");
    if (!invite.revokedAt && !invite.acceptedAt) {
      await tx.update(invitations).set({ revokedAt: new Date() }).where(eq(invitations.id, invite.id));
      await tx.insert(activityEvents).values({ id: randomUUID(), groupId: invite.groupId, actorId: session.user.id, type: "invitation.revoked", entityId: invite.id, summary: "Revoked an invitation" });
    }
  });
  revalidatePath("/groups");
  redirect("/groups");
}

export async function leaveGroupAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid() }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Invalid group.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, archived: groups.archived, createdBy: groups.createdBy }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [membership] = await tx.select({ role: groupMembers.role, leftAt: groupMembers.leftAt }).from(groupMembers)
      .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id))).limit(1);
    if (!membership || membership.leftAt) throw new UserFacingError("You are not an active member of this group.");
    if (group.createdBy === session.user.id && !group.archived) throw new UserFacingError("Transfer ownership to an active admin or archive the group before leaving.");
    const activeAdmins = await tx.select({ userId: groupMembers.userId }).from(groupMembers)
      .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.role, "admin"), isNull(groupMembers.leftAt)));
    if (membership.role === "admin" && activeAdmins.length <= 1 && !group.archived) throw new UserFacingError("Promote another admin or archive the group before leaving.");
    const now = new Date();
    await tx.update(groupMembers).set({ leftAt: now }).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id)));
    await tx.update(membershipEpisodes).set({ leftAt: now }).where(and(eq(membershipEpisodes.groupId, group.id), eq(membershipEpisodes.userId, session.user.id), isNull(membershipEpisodes.leftAt)));
    await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: group.id, userId: session.user.id, actorId: session.user.id, event: "left", oldRole: membership.role, reason: "member_left" });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "member.left", entityId: session.user.id, summary: "A member left; historical balances and obligations were preserved" });
  });
  revalidatePath("/"); revalidatePath("/groups"); revalidatePath(`/groups/${input.data.groupId}`); redirect("/groups");
}

export async function removeGroupMemberAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid(), userId: z.string().uuid(), reason: z.string().trim().min(3).max(500) }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Provide a member and a short removal reason.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, createdBy: groups.createdBy, archived: groups.archived }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [actor] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (actor?.role !== "admin") throw new UserFacingError("Only an active admin can remove a member.");
    if (input.data.userId === session.user.id) throw new UserFacingError("Use Leave group to remove yourself.");
    if (input.data.userId === group.createdBy && !group.archived) throw new UserFacingError("Transfer ownership before removing the creator.");
    const [target] = await tx.select({ role: groupMembers.role, leftAt: groupMembers.leftAt }).from(groupMembers)
      .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId))).limit(1);
    if (!target || target.leftAt) throw new UserFacingError("That person is not an active member.");
    if (target.role === "admin") {
      const admins = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.role, "admin"), isNull(groupMembers.leftAt)));
      if (admins.length <= 1 && !group.archived) throw new UserFacingError("Promote another admin or archive the group before removing the last admin.");
    }
    const now = new Date();
    await tx.update(groupMembers).set({ leftAt: now }).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId)));
    await tx.update(membershipEpisodes).set({ leftAt: now }).where(and(eq(membershipEpisodes.groupId, group.id), eq(membershipEpisodes.userId, input.data.userId), isNull(membershipEpisodes.leftAt)));
    await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: group.id, userId: input.data.userId, actorId: session.user.id, event: "removed", oldRole: target.role, reason: input.data.reason });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "member.removed", entityId: input.data.userId, summary: "An admin removed a member; historical balances and obligations were preserved" });
  });
  revalidatePath(`/groups/${input.data.groupId}`); redirect(`/groups/${input.data.groupId}`);
}

export async function changeGroupMemberRoleAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid(), userId: z.string().uuid(), role: z.enum(["admin", "member"]) }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Invalid role change.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, createdBy: groups.createdBy, archived: groups.archived }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [actor] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (actor?.role !== "admin") throw new UserFacingError("Only an active admin can change member roles.");
    const [target] = await tx.select({ role: groupMembers.role, leftAt: groupMembers.leftAt }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId))).limit(1);
    if (!target || target.leftAt) throw new UserFacingError("That person is not an active member.");
    if (group.createdBy === input.data.userId && input.data.role !== "admin") throw new UserFacingError("Transfer ownership before changing the creator to a member role.");
    if (target.role === input.data.role) return;
    if (target.role === "admin" && input.data.role === "member") {
      const admins = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.role, "admin"), isNull(groupMembers.leftAt)));
      if (admins.length <= 1 && !group.archived) throw new UserFacingError("A group must retain an active admin.");
    }
    await tx.update(groupMembers).set({ role: input.data.role }).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId)));
    await tx.update(membershipEpisodes).set({ role: input.data.role }).where(and(eq(membershipEpisodes.groupId, group.id), eq(membershipEpisodes.userId, input.data.userId), isNull(membershipEpisodes.leftAt)));
    await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: group.id, userId: input.data.userId, actorId: session.user.id, event: "role_changed", oldRole: target.role, newRole: input.data.role });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "member.role_changed", entityId: input.data.userId, summary: `Changed a member role to ${input.data.role}` });
  });
  revalidatePath(`/groups/${input.data.groupId}`); redirect(`/groups/${input.data.groupId}`);
}

export async function transferGroupOwnershipAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid(), userId: z.string().uuid() }).safeParse(Object.fromEntries(form));
  if (!input.success || input.data.userId === session.user.id) throw new UserFacingError("Choose another active member to receive group ownership.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, createdBy: groups.createdBy }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [actor] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    const [target] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId), isNull(groupMembers.leftAt))).limit(1);
    if (actor?.role !== "admin" || !target) throw new UserFacingError("Only an active admin can transfer ownership to an active member.");
    if (target.role !== "admin") {
      await tx.update(groupMembers).set({ role: "admin" }).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, input.data.userId)));
      await tx.update(membershipEpisodes).set({ role: "admin" }).where(and(eq(membershipEpisodes.groupId, group.id), eq(membershipEpisodes.userId, input.data.userId), isNull(membershipEpisodes.leftAt)));
      await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: group.id, userId: input.data.userId, actorId: session.user.id, event: "role_changed", oldRole: target.role, newRole: "admin", reason: "ownership_transfer" });
    }
    await tx.update(groups).set({ createdBy: input.data.userId }).where(eq(groups.id, group.id));
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "group.owner_transferred", entityId: input.data.userId, summary: "Transferred group ownership and admin responsibility" });
  });
  revalidatePath(`/groups/${input.data.groupId}`); redirect(`/groups/${input.data.groupId}`);
}

export async function archiveGroupAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const input = z.object({ groupId: z.string().uuid() }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new UserFacingError("Invalid group.");
  await db.transaction(async (tx) => {
    const [group] = await tx.select({ id: groups.id, archived: groups.archived }).from(groups).where(eq(groups.id, input.data.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    const [admin] = await tx.select({ role: groupMembers.role }).from(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt))).limit(1);
    if (admin?.role !== "admin") throw new UserFacingError("Only an active group admin can archive this group.");
    if (group.archived) return;
    await tx.update(groups).set({ archived: true }).where(eq(groups.id, group.id));
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: group.id, actorId: session.user.id, type: "group.archived", entityId: group.id, summary: "Archived the group; final settlements and history remain available" });
  });
  revalidatePath(`/groups/${input.data.groupId}`); revalidatePath("/groups"); redirect(`/groups/${input.data.groupId}`);
}

export async function acceptInvitationAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) redirect("/login");
  const token = z.string().min(32).max(100).safeParse(form.get("token"));
  if (!token.success) throw new UserFacingError("Invalid invitation link.");
  const tokenHash = createHash("sha256").update(token.data).digest("hex");
  const now = new Date();
  let acceptedGroupId = "";
  await db.transaction(async (tx) => {
    const [invite] = await tx.select().from(invitations).where(and(eq(invitations.tokenHash, tokenHash), gt(invitations.expiresAt, now), isNull(invitations.acceptedAt), isNull(invitations.revokedAt))).for("update").limit(1);
    if (!invite) throw new UserFacingError("This invitation has expired or has already been used.");
    if (invite.email && invite.email.toLowerCase() !== session.user.email!.toLowerCase()) throw new UserFacingError("Sign in with the email address this invitation was sent to.");
    const [group] = await tx.select({ id: groups.id, archived: groups.archived }).from(groups).where(eq(groups.id, invite.groupId)).for("update").limit(1);
    if (!group) throw new UserFacingError("Group not found.");
    if (group.archived) throw new UserFacingError("Archived groups do not accept new members.");
    const [existingMembership] = await tx.select().from(groupMembers).where(and(eq(groupMembers.groupId, invite.groupId), eq(groupMembers.userId, session.user.id))).limit(1);
    if (existingMembership && !existingMembership.leftAt) throw new UserFacingError("You are already an active member of this group.");
    await tx.insert(groupMembers).values({ groupId: invite.groupId, userId: session.user.id, role: "member", joinedAt: now, leftAt: null })
      .onConflictDoUpdate({ target: [groupMembers.groupId, groupMembers.userId], set: { role: "member", leftAt: null, joinedAt: now } });
    await tx.insert(membershipEpisodes).values({ id: randomUUID(), groupId: invite.groupId, userId: session.user.id, role: "member", joinedAt: now });
    await tx.update(invitations).set({ acceptedAt: now }).where(eq(invitations.id, invite.id));
    await tx.insert(membershipEvents).values({ id: randomUUID(), groupId: invite.groupId, userId: session.user.id, actorId: session.user.id, event: existingMembership ? "rejoined" : "joined", newRole: "member" });
    await tx.insert(activityEvents).values({ id: randomUUID(), groupId: invite.groupId, actorId: session.user.id, type: existingMembership ? "member.rejoined" : "member.joined", entityId: session.user.id, summary: existingMembership ? "A former member rejoined with fresh member access" : "A member joined the group" });
    acceptedGroupId = invite.groupId;
  });
  revalidatePath("/"); revalidatePath("/groups");
  redirect(`/groups/${acceptedGroupId}`);
}

// Forms use useActionState through ActionForm so expected validation and
// authorization failures are shown in the page rather than becoming HTTP 500s.
export async function signUpFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(signUpAction, previous, form); }
export async function createGroupFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(createGroupAction, previous, form); }
export async function createExpenseFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(createExpenseAction, previous, form); }
export async function editExpenseFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(editExpenseAction, previous, form); }
export async function deleteExpenseFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(deleteExpenseAction, previous, form); }
export async function createSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(createSettlementAction, previous, form); }
export async function reverseSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(reverseSettlementAction, previous, form); }
export async function acceptAccountingCutoverFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(acceptAccountingCutoverAction, previous, form); }
export async function confirmSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(confirmSettlementAction, previous, form); }
export async function disputeSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(disputeSettlementAction, previous, form); }
export async function cancelSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(cancelSettlementAction, previous, form); }
export async function reverseConfirmedSettlementFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(reverseConfirmedSettlementAction, previous, form); }
export async function createInvitationFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(createInvitationAction, previous, form); }
export async function revokeInvitationFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(revokeInvitationAction, previous, form); }
export async function acceptInvitationFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(acceptInvitationAction, previous, form); }
export async function leaveGroupFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(leaveGroupAction, previous, form); }
export async function removeGroupMemberFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(removeGroupMemberAction, previous, form); }
export async function changeGroupMemberRoleFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(changeGroupMemberRoleAction, previous, form); }
export async function transferGroupOwnershipFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(transferGroupOwnershipAction, previous, form); }
export async function archiveGroupFormAction(previous: ActionState, form: FormData): Promise<ActionState> { return withActionFeedback(archiveGroupAction, previous, form); }
