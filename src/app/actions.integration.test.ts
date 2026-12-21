import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const authHarness = vi.hoisted(() => ({ session: null as null | { user: { id: string; name: string; email: string } } }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => authHarness.session) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (location: string) => {
  const error = new Error("REDIRECT");
  Object.assign(error, { digest: `NEXT_REDIRECT;push;${location};307;` });
  throw error;
} }));

import * as actions from "@/app/actions";
import { db } from "@/db";
import {
  activityEvents, expensePayers, expenseRevisions, expenses, expenseShares, groupMembers,
  groups, invitations, settlements, users,
} from "@/db/schema";
import { calculateBalancesAfterSettlements, calculatePairwiseBalances, calculateSuggestedSettlements } from "@/lib/finance";
import { Pool } from "pg";
import { and, eq, isNull } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";

type TestUser = { id: string; name: string; email: string };
type FormField = [string, string];
const password = "SplitMate-Integration-Only-Password-2026";
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let primaryGroupId: string;

function form(fields: FormField[]) {
  const result = new FormData();
  for (const [key, value] of fields) result.append(key, value);
  return result;
}
function session(user: TestUser | null) {
  authHarness.session = user ? { user: { id: user.id, name: user.name, email: user.email } } : null;
}
async function redirectTo(action: Promise<unknown>, expectedPath?: RegExp) {
  try { await action; }
  catch (error) {
    const digest = (error as { digest?: string }).digest;
    expect(digest).toMatch(/^NEXT_REDIRECT;/);
    if (expectedPath) expect(digest).toMatch(expectedPath);
    return digest!;
  }
  throw new Error("Expected the server action to redirect.");
}
async function createUser(email: string, name: string): Promise<TestUser> {
  await redirectTo(actions.signUpFormAction({ error: null }, form([["name", name], ["email", email], ["password", password]])), /\/login\?created=1/);
  const [created] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.email, email));
  expect(created).toBeTruthy();
  return created;
}
async function createGroup(user: TestUser, name: string) {
  session(user);
  const result = await redirectTo(actions.createGroupAction(form([["name", name], ["category", "Trip"], ["description", "PostgreSQL integration fixture"]])), /\/groups\//);
  const groupId = result.match(/\/groups\/([0-9a-f-]{36})/i)![1];
  await db.update(groups).set({ accountingMode: "legacy", ledgerEpoch: 0 }).where(eq(groups.id, groupId));
  return groupId;
}
async function inviteUser(groupId: string, admin: TestUser, invited: TestUser) {
  session(admin);
  const redirect = await redirectTo(actions.createInvitationFormAction({ error: null }, form([["groupId", groupId], ["email", invited.email]])), /\?invite=/);
  const redirectUrl = new URL(redirect.split(";push;")[1].split(";307;")[0], "http://localhost");
  const inviteUrl = redirectUrl.searchParams.get("invite");
  expect(inviteUrl).toBeTruthy();
  const token = new URL(inviteUrl!).pathname.split("/").at(-1)!;
  const [invite] = await db.select().from(invitations).where(and(eq(invitations.groupId, groupId), eq(invitations.email, invited.email)));
  expect(invite.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
  expect(invite.tokenHash).not.toBe(token);
  session(invited);
  await redirectTo(actions.acceptInvitationFormAction({ error: null }, form([["token", token]])), /\/groups\//);
  const [membership] = await db.select().from(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, invited.id)));
  expect(membership.leftAt).toBeNull();
  expect(membership.role).toBe("member");
  const [used] = await db.select().from(invitations).where(eq(invitations.id, invite.id));
  expect(used.acceptedAt).toBeTruthy();
}
function expenseFields(input: {
  groupId: string; requestKey?: string; expenseId?: string; description: string; amount: string;
  payerAmounts: Record<string, string>; participantIds: string[]; method?: "equal" | "exact" | "percentage" | "weighted";
  splitValues?: Record<string, string>;
}) {
  const method = input.method ?? "equal";
  const fields: FormField[] = [["groupId", input.groupId], ["description", input.description], ["amount", input.amount], ["category", "Food"], ["splitMethod", method]];
  if (input.expenseId) fields.push(["expenseId", input.expenseId]);
  else fields.push(["requestKey", input.requestKey ?? randomUUID()]);
  for (const [userId, amount] of Object.entries(input.payerAmounts)) fields.push(["payerIds", userId], [`payerAmount_${userId}`, amount]);
  for (const userId of input.participantIds) {
    fields.push(["participantIds", userId]);
    if (method !== "equal") fields.push([`shareValue_${userId}`, input.splitValues?.[userId] ?? ""]);
  }
  return fields;
}
async function createExpense(creator: TestUser, fields: FormField[]) {
  session(creator);
  const result = await redirectTo(actions.createExpenseFormAction({ error: null }, form(fields)));
  expect(result).toMatch(/\/groups\//);
  const requestKey = fields.find(([key]) => key === "requestKey")![1];
  const [expense] = await db.select().from(expenses).where(eq(expenses.requestKey, requestKey));
  expect(expense).toBeTruthy();
  return expense;
}
async function sharesFor(expenseId: string) {
  const rows = await db.select().from(expenseShares).where(eq(expenseShares.expenseId, expenseId));
  return Object.fromEntries(rows.map((row) => [row.userId, row.amount]));
}
async function groupBalances(groupId: string) {
  const expenseRows = await db.select().from(expenses).where(and(eq(expenses.groupId, groupId), isNull(expenses.deletedAt)));
  const expenseIds = expenseRows.map((row) => row.id);
  const payerRows = expenseIds.length ? await db.select().from(expensePayers) : [];
  const shareRows = expenseIds.length ? await db.select().from(expenseShares) : [];
  const scopedPayers = payerRows.filter((row) => expenseIds.includes(row.expenseId));
  const scopedShares = shareRows.filter((row) => expenseIds.includes(row.expenseId));
  const settlementRows = await db.select().from(settlements).where(eq(settlements.groupId, groupId));
  return calculateBalancesAfterSettlements(expenseRows.map((expense) => ({
    payers: scopedPayers.filter((row) => row.expenseId === expense.id).map((row) => ({ memberId: row.userId, amount: row.amount })),
    shares: Object.fromEntries(scopedShares.filter((row) => row.expenseId === expense.id).map((row) => [row.userId, row.amount])),
  })), settlementRows, [alice.id, bob.id]);
}
async function makeSettlement(groupId: string, payer: TestUser, recipient: TestUser, amount: string, requestKey = randomUUID()) {
  session(payer);
  return actions.createSettlementFormAction({ error: null }, form([
    ["groupId", groupId], ["recipientId", recipient.id], ["amount", amount], ["requestKey", requestKey], ["method", "upi"], ["reference", "integration-test"],
  ]));
}

const integrationDescribe = process.env.SPLITMATE_TEST_DATABASE === "splitmate_phase2_20261022" ? describe : describe.skip;
integrationDescribe("real PostgreSQL server-action integration", () => {
  beforeAll(async () => {
    expect(process.env.SPLITMATE_TEST_DATABASE).toBe("splitmate_phase2_20261022");
    expect(process.env.DATABASE_URL).toContain("splitmate_phase2_20261022");
    const client = (db as unknown as { $client: Pool }).$client;
    const { rows: [connection] } = await client.query("select current_database() as name");
    expect(connection.name).toBe("splitmate_phase2_20261022");
    const { rows: [migration] } = await client.query("select count(*)::int as count from drizzle.__drizzle_migrations");
    expect(migration.count).toBeGreaterThanOrEqual(2);
    const constraintNames = await client.query("select conname from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname=$1 and c.contype=$2 and c.conname=any($3::text[])", ["public", "c", ["expenses_amount_check", "expense_payers_amount_check", "expense_shares_amount_check", "settlements_amount_check"]]);
    expect(constraintNames.rows.map((row: { conname: string }) => row.conname).sort()).toEqual([
      "expense_payers_amount_check", "expense_shares_amount_check", "expenses_amount_check", "settlements_amount_check",
    ]);
    alice = await createUser(`phase2-${runId}-alice@example.test`, "Phase Two Alice");
    bob = await createUser(`phase2-${runId}-bob@example.test`, "Phase Two Bob");
    carol = await createUser(`phase2-${runId}-carol@example.test`, "Phase Two Carol");
    primaryGroupId = await createGroup(alice, `Phase 2 Main ${runId}`);
    await inviteUser(primaryGroupId, alice, bob);
  }, 30000);

  beforeEach(() => session(null));
  afterAll(async () => {
    session(null);
    const client = (db as unknown as { $client: Pool }).$client;
    await client.end();
  });

  it("creates real users; rejects a normalized duplicate with no extra row", async () => {
    const normalizedDuplicate = await actions.signUpFormAction({ error: null }, form([
      ["name", "Alice Duplicate"], ["email", alice.email.toUpperCase()], ["password", password],
    ]));
    expect(normalizedDuplicate.error).toMatch(/already uses that email/i);
    const count = await db.select({ id: users.id }).from(users).where(eq(users.email, alice.email));
    expect(count).toHaveLength(1);
  });

  it("validates expense amount before writes and rejects unauthorized group creation without writes", async () => {
    const before = await db.select({ id: expenses.id }).from(expenses).where(eq(expenses.groupId, primaryGroupId));
    session(alice);
    const invalid = await actions.createExpenseFormAction({ error: null }, form(expenseFields({
      groupId: primaryGroupId, description: "Out of range", amount: "21474836.48", payerAmounts: { [alice.id]: "21474836.48" }, participantIds: [alice.id, bob.id],
    })));
    expect(invalid.error).toMatch(/21,474,836\.47/);
    const after = await db.select({ id: expenses.id }).from(expenses).where(eq(expenses.groupId, primaryGroupId));
    expect(after).toHaveLength(before.length);

    const privateGroup = await createGroup(carol, `Private ${runId}`);
    session(alice);
    const rejected = await actions.createExpenseFormAction({ error: null }, form(expenseFields({
      groupId: privateGroup, description: "Cross group", amount: "10.00", payerAmounts: { [alice.id]: "10.00" }, participantIds: [alice.id],
    })));
    expect(rejected.error).toMatch(/not a member/i);
    expect(await db.select({ id: expenses.id }).from(expenses).where(eq(expenses.groupId, privateGroup))).toHaveLength(0);
  });

  it.each([
    ["equal", "120.00", {}, [6000, 6000]],
    ["exact", "100.00", { ["alice"]: "20.00", ["bob"]: "80.00" }, [2000, 8000]],
    ["percentage", "100.00", { ["alice"]: "25", ["bob"]: "75" }, [2500, 7500]],
    ["weighted", "100.00", { ["alice"]: "1", ["bob"]: "3" }, [2500, 7500]],
  ] as const)("persists %s split shares as integer minor units", async (method, amount, rawValues, expected) => {
    const splitValues = method === "equal" ? {} : { [alice.id]: rawValues.alice, [bob.id]: rawValues.bob };
    const expense = await createExpense(alice, expenseFields({
      groupId: primaryGroupId, description: `${method} ${runId}`, amount, payerAmounts: { [alice.id]: amount }, participantIds: [alice.id, bob.id], method, splitValues,
    }));
    const actual = await sharesFor(expense.id);
    expect(actual[alice.id]).toBe(expected[0]); expect(actual[bob.id]).toBe(expected[1]);
    expect(Object.values(actual).reduce((sum, value) => sum + value, 0)).toBe(Math.round(Number(amount) * 100));
  });

  it("supports multiple payers whose integer contributions reconcile", async () => {
    const expense = await createExpense(alice, expenseFields({
      groupId: primaryGroupId, description: `Multiple payer ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "40.00", [bob.id]: "60.00" }, participantIds: [alice.id, bob.id],
    }));
    const payers = await db.select().from(expensePayers).where(eq(expensePayers.expenseId, expense.id));
    expect(payers).toHaveLength(2);
    expect(payers.reduce((sum, payer) => sum + payer.amount, 0)).toBe(10000);
  });

  it("enforces expense request-key idempotency and retains a single activity event", async () => {
    const requestKey = randomUUID();
    const fields = expenseFields({ groupId: primaryGroupId, requestKey, description: `Idempotent ${runId}`, amount: "10.00", payerAmounts: { [alice.id]: "10.00" }, participantIds: [alice.id, bob.id] });
    await createExpense(alice, fields);
    session(alice);
    await redirectTo(actions.createExpenseFormAction({ error: null }, form(fields)));
    const rows = await db.select({ id: expenses.id }).from(expenses).where(eq(expenses.requestKey, requestKey));
    expect(rows).toHaveLength(1);
    const events = await db.select({ id: activityEvents.id }).from(activityEvents).where(and(eq(activityEvents.groupId, primaryGroupId), eq(activityEvents.type, "expense.created"), eq(activityEvents.entityId, rows[0].id)));
    expect(events).toHaveLength(1);
  });

  it("blocks a non-creator member from editing without creating a revision", async () => {
    const expense = await createExpense(alice, expenseFields({ groupId: primaryGroupId, description: `Owned ${runId}`, amount: "20.00", payerAmounts: { [alice.id]: "20.00" }, participantIds: [alice.id, bob.id] }));
    session(bob);
    const rejected = await actions.editExpenseFormAction({ error: null }, form(expenseFields({
      groupId: primaryGroupId, expenseId: expense.id, description: "Unauthorized edit", amount: "30.00", payerAmounts: { [alice.id]: "30.00" }, participantIds: [alice.id, bob.id],
    })));
    expect(rejected.error).toMatch(/creator or a group admin/i);
    const [persisted] = await db.select().from(expenses).where(eq(expenses.id, expense.id));
    expect(persisted.amount).toBe(2000);
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(0);
  });

  it("edits with a revision, soft-deletes, and preserves prior shares", async () => {
    const expense = await createExpense(alice, expenseFields({ groupId: primaryGroupId, description: `Editable ${runId}`, amount: "20.00", payerAmounts: { [alice.id]: "20.00" }, participantIds: [alice.id, bob.id] }));
    session(alice);
    await redirectTo(actions.editExpenseFormAction({ error: null }, form(expenseFields({
      groupId: primaryGroupId, expenseId: expense.id, description: `Edited ${runId}`, amount: "30.00", payerAmounts: { [alice.id]: "30.00" }, participantIds: [alice.id, bob.id],
    }))));
    const [edited] = await db.select().from(expenses).where(eq(expenses.id, expense.id));
    expect(edited.amount).toBe(3000);
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(1);
    await redirectTo(actions.deleteExpenseFormAction({ error: null }, form([["expenseId", expense.id]])));
    const [deleted] = await db.select().from(expenses).where(eq(expenses.id, expense.id));
    expect(deleted.deletedAt).toBeTruthy();
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(2);
    expect(await db.select().from(expenseShares).where(eq(expenseShares.expenseId, expense.id))).toHaveLength(2);
    expect(await db.select().from(expenses).where(and(eq(expenses.id, expense.id), isNull(expenses.deletedAt)))).toHaveLength(0);
  });

  it("records a partial payment, rejects overpayment, reverses, then settles to zero", async () => {
    const groupId = await createGroup(alice, `Settlement ${runId}`);
    await inviteUser(groupId, alice, bob);
    await createExpense(alice, expenseFields({ groupId, description: `Debt ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "100.00" }, participantIds: [alice.id, bob.id] }));
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 5000, [bob.id]: -5000 });

    const idempotencyKey = randomUUID();
    await redirectTo(makeSettlement(groupId, bob, alice, "10.00", idempotencyKey));
    await redirectTo(makeSettlement(groupId, bob, alice, "10.00", idempotencyKey));
    expect(await db.select().from(settlements).where(eq(settlements.requestKey, idempotencyKey))).toHaveLength(1);
    expect(await db.select().from(activityEvents).where(and(eq(activityEvents.groupId, groupId), eq(activityEvents.type, "settlement.created")))).toHaveLength(1);
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 4000, [bob.id]: -4000 });

    await redirectTo(makeSettlement(groupId, bob, alice, "20.00"));
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 2000, [bob.id]: -2000 });
    const excessive = await actions.createSettlementFormAction({ error: null }, form([
      ["groupId", groupId], ["recipientId", alice.id], ["amount", "20.01"], ["requestKey", randomUUID()], ["method", "cash"],
    ]));
    expect(excessive.error).toMatch(/exceed/i);
    expect(await db.select().from(settlements).where(eq(settlements.groupId, groupId))).toHaveLength(2);

    const activeSettlements = await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), isNull(settlements.reversedAt)));
    const partial = activeSettlements.find((row) => row.amount === 2000)!;
    session(bob);
    await redirectTo(actions.reverseSettlementFormAction({ error: null }, form([["settlementId", partial.id], ["note", "test correction"]])));
    const [reversed] = await db.select().from(settlements).where(eq(settlements.id, partial.id));
    expect(reversed.reversedAt).toBeTruthy(); expect(reversed.reversalNote).toBe("test correction");
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 4000, [bob.id]: -4000 });
    await redirectTo(makeSettlement(groupId, bob, alice, "40.00"));
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 0, [bob.id]: 0 });
  });

  it("blocks expense edits and deletion that would alter balances after a legacy settlement", async () => {
    const editGroup = await createGroup(alice, `Settled Edit ${runId}`);
    await inviteUser(editGroup, alice, bob);
    const editable = await createExpense(alice, expenseFields({ groupId: editGroup, description: `Prepaid edit ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "100.00" }, participantIds: [alice.id, bob.id] }));
    await redirectTo(makeSettlement(editGroup, bob, alice, "50.00"));
    session(alice);
    const blockedEdit = await actions.editExpenseFormAction({ error: null }, form(expenseFields({
      groupId: editGroup, expenseId: editable.id, description: `Reduced settled expense ${runId}`, amount: "60.00", payerAmounts: { [alice.id]: "60.00" }, participantIds: [alice.id, bob.id],
    })));
    expect(blockedEdit.error).toMatch(/alter balances/i);
    expect(await groupBalances(editGroup)).toMatchObject({ [alice.id]: 0, [bob.id]: 0 });

    const deleteGroup = await createGroup(alice, `Settled Delete ${runId}`);
    await inviteUser(deleteGroup, alice, bob);
    const deletable = await createExpense(alice, expenseFields({ groupId: deleteGroup, description: `Prepaid deletion ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "100.00" }, participantIds: [alice.id, bob.id] }));
    await redirectTo(makeSettlement(deleteGroup, bob, alice, "50.00"));
    session(alice);
    const blockedDelete = await actions.deleteExpenseFormAction({ error: null }, form([["expenseId", deletable.id]]));
    expect(blockedDelete.error).toMatch(/alter balances/i);
    expect(await db.select().from(expenses).where(and(eq(expenses.id, deletable.id), isNull(expenses.deletedAt)))).toHaveLength(1);
    expect(await groupBalances(deleteGroup)).toMatchObject({ [alice.id]: 0, [bob.id]: 0 });
  });

  it("verifies current group-net settlement behavior against per-expense pairwise obligations", async () => {
    const groupId = await createGroup(alice, `Netting ${runId}`);
    await inviteUser(groupId, alice, bob);
    await inviteUser(groupId, alice, carol);
    await createExpense(alice, expenseFields({ groupId, description: `B owes A ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "100.00" }, participantIds: [alice.id, bob.id] }));
    await createExpense(carol, expenseFields({ groupId, description: `A owes C ${runId}`, amount: "100.00", payerAmounts: { [carol.id]: "100.00" }, participantIds: [alice.id, carol.id] }));
    const balances = await groupBalances(groupId);
    expect(balances).toMatchObject({ [alice.id]: 0, [bob.id]: -5000, [carol.id]: 5000 });
    expect(calculateSuggestedSettlements(balances)).toEqual([{ from: bob.id, to: carol.id, amount: 5000 }]);
    expect(calculatePairwiseBalances([
      { payers: [{ memberId: alice.id, amount: 10000 }], shares: { [alice.id]: 5000, [bob.id]: 5000 } },
      { payers: [{ memberId: carol.id, amount: 10000 }], shares: { [alice.id]: 5000, [carol.id]: 5000 } },
    ])).toEqual(expect.arrayContaining([
      { from: bob.id, to: alice.id, amount: 5000 }, { from: alice.id, to: carol.id, amount: 5000 },
    ]));
    await redirectTo(makeSettlement(groupId, bob, carol, "50.00"));
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 0, [bob.id]: 0, [carol.id]: 0 });
  });

  it("serializes concurrent settlement attempts and rejects the excess one", async () => {
    const groupId = await createGroup(alice, `Concurrent ${runId}`);
    await inviteUser(groupId, alice, bob);
    await createExpense(alice, expenseFields({ groupId, description: `Concurrent debt ${runId}`, amount: "100.00", payerAmounts: { [alice.id]: "100.00" }, participantIds: [alice.id, bob.id] }));
    const outcomes = await Promise.allSettled([
      makeSettlement(groupId, bob, alice, "30.00"),
      makeSettlement(groupId, bob, alice, "30.00"),
    ]);
    const redirectOutcomes = outcomes.filter((result) => result.status === "rejected" && (result.reason as { digest?: string }).digest?.startsWith("NEXT_REDIRECT;"));
    expect(redirectOutcomes, JSON.stringify(outcomes.map((result) => result.status === "fulfilled"
      ? { status: result.status, error: result.value.error }
      : { status: result.status, name: result.reason?.name, digest: result.reason?.digest, message: result.reason?.message }))).toHaveLength(1);
    const rejectedAction = outcomes.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<{ error: string | null }>;
    expect(rejectedAction.value.error).toMatch(/exceed/i);
    const active = await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), isNull(settlements.reversedAt)));
    expect(active.reduce((sum, row) => sum + row.amount, 0)).toBe(3000);
    expect(await groupBalances(groupId)).toMatchObject({ [alice.id]: 2000, [bob.id]: -2000 });
  });

  it("persists data for a new database read and keeps monetary storage integer-valued", async () => {
    const client = (db as unknown as { $client: Pool }).$client;
    const { rows: [fresh] } = await client.query("select e.amount, s.amount as share from expenses e join expense_shares s on s.expense_id=e.id where e.group_id=$1 order by e.created_at limit 1", [primaryGroupId]);
    expect(Number.isInteger(fresh.amount)).toBe(true);
    expect(Number.isInteger(fresh.share)).toBe(true);
  });
});
