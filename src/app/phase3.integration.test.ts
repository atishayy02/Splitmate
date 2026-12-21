import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const authHarness = vi.hoisted(() => ({
  session: null as null | { user: { id: string; name: string; email: string } },
  auth: vi.fn(async () => null as null | { user: { id: string; name: string; email: string } }),
}));
vi.mock("@/auth", () => ({ auth: authHarness.auth }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (location: string) => { const error = new Error("REDIRECT"); Object.assign(error, { digest: `NEXT_REDIRECT;push;${location};307;` }); throw error; } }));

import * as actions from "@/app/actions";
import { db } from "@/db";
import { loadLegacyOpeningSnapshot, loadPairwiseLedger } from "@/lib/accounting-db";
import { activityEvents, expenseRevisions, expenses, groupAccountingCutovers, groupMembers, groups, membershipEpisodes, openingObligations, settlementEvents, settlements, users } from "@/db/schema";
import { calculateBalancesFromPairwiseObligations } from "@/lib/finance";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

type User = { id: string; name: string; email: string };
type Field = [string, string];
const databaseName = "splitmate_phase3_20261023";
const password = "SplitMate-Phase3-Integration-Only-Password";
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
let alice: User;
let bob: User;
let carol: User;

function form(fields: Field[]) { const value = new FormData(); for (const [key, item] of fields) value.append(key, item); return value; }
function asUser(user: User | null) {
  authHarness.session = user ? { user: { id: user.id, name: user.name, email: user.email } } : null;
  authHarness.auth.mockResolvedValue(authHarness.session);
}
async function redirectTo(action: Promise<unknown>, path = /\/(?:groups|expenses)(?:\/|[;?]|$)/) {
  try { await action; } catch (error) {
    const digest = (error as { digest?: string }).digest;
    expect(digest).toMatch(/^NEXT_REDIRECT;/); expect(digest).toMatch(path); return;
  }
  throw new Error("Expected a server-action redirect.");
}
async function createUser(label: string): Promise<User> {
  const email = `phase3-${runId}-${label.toLowerCase()}@example.test`;
  await redirectTo(actions.signUpFormAction({ error: null }, form([["name", label], ["email", email], ["password", password]])), /\/login\?created=1/);
  const [user] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.email, email));
  expect(user, "Signup should persist an isolated scratch-database user.").toBeTruthy();
  return user;
}
async function createGroup(owner: User, name: string, legacy = false) {
  if (!owner?.id) throw new Error("Missing isolated test user fixture.");
  asUser(owner);
  if (!authHarness.session?.user?.id) throw new Error("Test session was not set before group creation.");
  let redirectDigest = "";
  try { await actions.createGroupAction(form([["name", name], ["category", "Trip"]])); } catch (error) { redirectDigest = (error as { digest?: string }).digest ?? ""; if (!redirectDigest) throw error; }
  const id = redirectDigest.match(/\/groups\/([0-9a-f-]{36})/i)?.[1];
  expect(id, redirectDigest).toBeTruthy();
  if (legacy) await db.update(groups).set({ accountingMode: "legacy", ledgerEpoch: 0 }).where(eq(groups.id, id!));
  return id!;
}
async function invite(owner: User, invitee: User, groupId: string) {
  asUser(owner);
  let digest = "";
  try { await actions.createInvitationFormAction({ error: null }, form([["groupId", groupId], ["email", invitee.email]])); } catch (error) { digest = (error as { digest?: string }).digest ?? ""; }
  const redirectUrl = new URL(digest.split(";push;")[1].split(";307;")[0], "http://localhost");
  const token = new URL(redirectUrl.searchParams.get("invite")!).pathname.split("/").at(-1)!;
  asUser(invitee);
  await redirectTo(actions.acceptInvitationFormAction({ error: null }, form([["token", token]])));
  return token;
}
function expenseFields(input: { groupId: string; description: string; amount: string; payer: User; members: User[]; expenseId?: string; requestKey?: string }) {
  const fields: Field[] = [["groupId", input.groupId], ["description", input.description], ["amount", input.amount], ["category", "Food"], ["splitMethod", "equal"]];
  if (input.expenseId) fields.push(["expenseId", input.expenseId]); else fields.push(["requestKey", input.requestKey ?? randomUUID()]);
  fields.push(["payerIds", input.payer.id], [`payerAmount_${input.payer.id}`, input.amount]);
  for (const member of input.members) fields.push(["participantIds", member.id]);
  return fields;
}
async function createExpense(payer: User, groupId: string, members: User[], amount = "100.00") {
  asUser(payer);
  const fields = expenseFields({ groupId, description: `Phase 3 expense ${runId}`, amount, payer, members });
  await redirectTo(actions.createExpenseFormAction({ error: null }, form(fields)));
  const [expense] = await db.select().from(expenses).where(eq(expenses.requestKey, fields.find(([key]) => key === "requestKey")![1]));
  return expense;
}
async function createPayment(payer: User, recipient: User, groupId: string, amount: string, requestKey = randomUUID()) {
  asUser(payer);
  return actions.createSettlementFormAction({ error: null }, form([["groupId", groupId], ["recipientId", recipient.id], ["amount", amount], ["requestKey", requestKey], ["method", "upi"]]));
}
async function pairwiseBalances(groupId: string) {
  const [group] = await db.select({ epoch: groups.ledgerEpoch }).from(groups).where(eq(groups.id, groupId));
  const ledger = await loadPairwiseLedger(groupId, group.epoch);
  const members = await db.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId));
  return { ledger, balances: calculateBalancesFromPairwiseObligations(ledger.obligations, members.map((row) => row.userId)) };
}
async function settleTransition(action: (previous: { error: string | null }, form: FormData) => Promise<{ error: string | null }>, settlementId: string, actor: User, note?: string, requestKey = randomUUID()) {
  asUser(actor);
  return action({ error: null }, form([["settlementId", settlementId], ["requestKey", requestKey], ...(note ? [["note", note] as Field] : [])]));
}

const pgDescribe = process.env.SPLITMATE_TEST_DATABASE === databaseName ? describe : describe.skip;
pgDescribe("Phase 3 real PostgreSQL accounting and lifecycle", () => {
  beforeAll(async () => {
    expect(process.env.SPLITMATE_TEST_DATABASE).toBe(databaseName);
    expect(process.env.DATABASE_URL).toContain(databaseName);
    const client = (db as unknown as { $client: Pool }).$client;
    const [{ name }] = (await client.query("select current_database() as name")).rows;
    expect(name).toBe(databaseName);
    const [{ count }] = (await client.query("select count(*)::int as count from drizzle.__drizzle_migrations")).rows;
    expect(count).toBeGreaterThanOrEqual(3);
    alice = await createUser("Alice"); bob = await createUser("Bob"); carol = await createUser("Carol");
  }, 30000);
  beforeEach(() => asUser(null));
  afterAll(async () => { asUser(null); await (db as unknown as { $client: Pool }).$client.end(); });

  it("reconciles a legacy group idempotently without changing net or double-counting history", async () => {
    const groupId = await createGroup(alice, `Cutover ${runId}`, true);
    await invite(alice, bob, groupId);
    await createExpense(bob, groupId, [alice, bob], "120.00");
    await redirectTo(createPayment(alice, bob, groupId, "20.00"));
    await redirectTo(createPayment(alice, bob, groupId, "40.00"));
    const preview = await loadLegacyOpeningSnapshot(db, groupId);
    expect(preview.memberBalances).toEqual({ [alice.id]: 0, [bob.id]: 0 });
    expect(preview.obligations).toEqual([]);
    const before = preview.memberBalances;
    const outcomes = await Promise.allSettled([
      actions.acceptAccountingCutoverFormAction({ error: null }, form([["groupId", groupId], ["snapshotHash", preview.hash]])),
      actions.acceptAccountingCutoverFormAction({ error: null }, form([["groupId", groupId], ["snapshotHash", preview.hash]])),
    ]);
    expect(outcomes.filter((row) => row.status === "rejected" && (row.reason as { digest?: string }).digest?.startsWith("NEXT_REDIRECT;"))).toHaveLength(2);
    const [group] = await db.select().from(groups).where(eq(groups.id, groupId));
    expect(group.accountingMode).toBe("pairwise"); expect(group.ledgerEpoch).toBe(1);
    expect(await db.select().from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, groupId))).toHaveLength(1);
    expect(await db.select().from(openingObligations).where(eq(openingObligations.cutoverId, (await db.select().from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, groupId)))[0].id))).toHaveLength(0);
    const legacyRows = await db.select().from(settlements).where(eq(settlements.groupId, groupId));
    expect(legacyRows).toHaveLength(2); expect(legacyRows.every((row) => row.status === "legacy" && !row.reversedAt)).toBe(true);
    const after = await pairwiseBalances(groupId);
    expect(after.balances).toEqual(before);
    expect(after.ledger.settlementRows).toHaveLength(0);
    const [cutover] = await db.select().from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, groupId));
    expect(cutover.acceptedBy).toBe(alice.id); expect(cutover.snapshotHash).toBe(preview.hash);
  }, 30000);

  it("accepts a zero-sum non-zero opening snapshot without changing member balances", async () => {
    const groupId = await createGroup(alice, `Nonzero cutover ${runId}`, true);
    await invite(alice, bob, groupId);
    await createExpense(alice, groupId, [alice, bob], "100.00");
    const preview = await loadLegacyOpeningSnapshot(db, groupId);
    expect(preview.memberBalances).toEqual({ [alice.id]: 5000, [bob.id]: -5000 });
    expect(preview.memberBalances[alice.id] + preview.memberBalances[bob.id]).toBe(0);
    expect(preview.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 5000 }]);
    asUser(alice);
    await redirectTo(actions.acceptAccountingCutoverFormAction({ error: null }, form([["groupId", groupId], ["snapshotHash", preview.hash]])));
    const after = await pairwiseBalances(groupId);
    expect(after.balances).toEqual(preview.memberBalances);
    expect(after.ledger.obligations).toEqual(preview.obligations);
    expect(after.ledger.settlementRows).toHaveLength(0);
    expect(await db.select().from(expenses).where(and(eq(expenses.groupId, groupId), eq(expenses.ledgerEpoch, 1)))).toHaveLength(0);
  });

  it("keeps proposed payments pending, confirms partial payments, records dispute/cancel/reversal, and guards pair capacity", async () => {
    const groupId = await createGroup(alice, `Pair states ${runId}`);
    await invite(alice, bob, groupId);
    await createExpense(alice, groupId, [alice, bob]);
    const initial = await pairwiseBalances(groupId);
    expect(initial.ledger.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 5000 }]);
    const pending = createPayment(bob, alice, groupId, "20.00");
    await redirectTo(pending);
    const [payment] = await db.select().from(settlements).where(eq(settlements.groupId, groupId));
    expect(payment.status).toBe("pending");
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual(initial.ledger.obligations);
    await redirectTo(createPayment(bob, alice, groupId, "30.00"));
    const tooMuch = await createPayment(bob, alice, groupId, "0.01");
    expect((await tooMuch).error).toMatch(/pending payments/i);
    expect(await db.select().from(settlements).where(eq(settlements.groupId, groupId))).toHaveLength(2);

    await redirectTo(settleTransition(actions.confirmSettlementFormAction, payment.id, alice));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 3000 }]);
    const remainingPending = (await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending"))))[0];
    await redirectTo(settleTransition(actions.disputeSettlementFormAction, remainingPending.id, alice, "Not received"));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 3000 }]);
    await redirectTo(createPayment(bob, alice, groupId, "10.00"));
    const cancelPending = (await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending"))))[0];
    await redirectTo(settleTransition(actions.cancelSettlementFormAction, cancelPending.id, bob));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 3000 }]);
    await redirectTo(createPayment(bob, alice, groupId, "30.00"));
    const finalPending = (await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending"))))[0];
    await redirectTo(settleTransition(actions.confirmSettlementFormAction, finalPending.id, alice));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([]);
    await redirectTo(settleTransition(actions.reverseConfirmedSettlementFormAction, finalPending.id, bob, "Correcting a test payment"));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([{ from: bob.id, to: alice.id, amount: 3000 }]);
    expect(await db.select().from(settlementEvents).where(eq(settlementEvents.settlementId, finalPending.id))).toHaveLength(3);
    expect(await db.select().from(activityEvents).where(and(eq(activityEvents.groupId, groupId), eq(activityEvents.entityId, finalPending.id)))).toHaveLength(3);
  });

  it("blocks expense edits/deletion that alter settled pair obligations and records safe edits", async () => {
    const groupId = await createGroup(alice, `Expense guard ${runId}`);
    await invite(alice, bob, groupId);
    const expense = await createExpense(alice, groupId, [alice, bob]);
    asUser(alice);
    await redirectTo(actions.editExpenseFormAction({ error: null }, form(expenseFields({ groupId, expenseId: expense.id, description: "Safe pre-payment edit", amount: "120.00", payer: alice, members: [alice, bob] }))));
    await redirectTo(createPayment(bob, alice, groupId, "20.00"));
    const [pending] = await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending")));
    asUser(alice);
    const blockedEdit = await actions.editExpenseFormAction({ error: null }, form(expenseFields({ groupId, expenseId: expense.id, description: "Unsafe edit", amount: "100.00", payer: alice, members: [alice, bob] })));
    expect(blockedEdit.error).toMatch(/pending or confirmed payment/i);
    const blockedDelete = await actions.deleteExpenseFormAction({ error: null }, form([["expenseId", expense.id]]));
    expect(blockedDelete.error).toMatch(/pending or confirmed payment/i);
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(1);
    expect((await db.select().from(expenses).where(eq(expenses.id, expense.id)))[0].deletedAt).toBeNull();
    await redirectTo(settleTransition(actions.cancelSettlementFormAction, pending.id, bob));
    asUser(alice);
    await redirectTo(actions.deleteExpenseFormAction({ error: null }, form([["expenseId", expense.id]])));
    expect((await db.select().from(expenses).where(eq(expenses.id, expense.id)))[0].deletedAt).toBeTruthy();
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(2);
  });

  it("serializes pairwise payment attempts and rejects excess including a cross-creditor payment", async () => {
    const groupId = await createGroup(alice, `Concurrency ${runId}`);
    await invite(alice, bob, groupId); await invite(alice, carol, groupId);
    await createExpense(alice, groupId, [alice, bob]);
    const cross = await createPayment(bob, carol, groupId, "1.00");
    expect((await cross).error).toMatch(/pairwise obligation/i);
    const results = await Promise.allSettled([createPayment(bob, alice, groupId, "30.00"), createPayment(bob, alice, groupId, "30.00")]);
    expect(results.filter((result) => result.status === "rejected" && (result.reason as { digest?: string }).digest?.startsWith("NEXT_REDIRECT;"))).toHaveLength(1);
    expect(results.filter((result) => result.status === "fulfilled" && result.value.error?.match(/pending payments/i))).toHaveLength(1);
    const settledRows = await db.select().from(settlements).where(eq(settlements.groupId, groupId));
    expect(settledRows.filter((row) => row.status === "pending")).toHaveLength(1);
    expect(settledRows.filter((row) => row.status === "pending").reduce((sum, row) => sum + row.amount, 0)).toBe(3000);
  });

  it("preserves balances after removal, supports former-member settlement, and requires succession before departure", async () => {
    const groupId = await createGroup(alice, `Lifecycle ${runId}`);
    const aliceInvite = await invite(alice, bob, groupId);
    expect(aliceInvite).toBeTruthy();
    await createExpense(alice, groupId, [alice, bob]);
    asUser(alice);
    await redirectTo(actions.removeGroupMemberFormAction({ error: null }, form([["groupId", groupId], ["userId", bob.id], ["reason", "Test member departure"]])));
    expect((await pairwiseBalances(groupId)).balances).toMatchObject({ [alice.id]: 5000, [bob.id]: -5000 });
    const membership = (await db.select().from(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, bob.id))))[0];
    expect(membership.leftAt).toBeTruthy();
    await redirectTo(createPayment(bob, alice, groupId, "50.00"));
    const pending = (await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending"))))[0];
    await redirectTo(settleTransition(actions.confirmSettlementFormAction, pending.id, alice));
    expect((await pairwiseBalances(groupId)).balances).toMatchObject({ [alice.id]: 0, [bob.id]: 0 });
    const newExpense = await actions.createExpenseFormAction({ error: null }, form(expenseFields({ groupId, description: "Former user blocked", amount: "10.00", payer: bob, members: [alice, bob] })));
    expect(newExpense.error).toMatch(/current group member/i);

    const successionGroup = await createGroup(alice, `Succession ${runId}`);
    await invite(alice, bob, successionGroup); await invite(alice, carol, successionGroup);
    asUser(alice);
    await redirectTo(actions.transferGroupOwnershipFormAction({ error: null }, form([["groupId", successionGroup], ["userId", bob.id]])));
    await redirectTo(actions.transferGroupOwnershipFormAction({ error: null }, form([["groupId", successionGroup], ["userId", carol.id]])));
    await redirectTo(actions.leaveGroupFormAction({ error: null }, form([["groupId", successionGroup]])));
    const [owner] = await db.select({ createdBy: groups.createdBy }).from(groups).where(eq(groups.id, successionGroup));
    expect(owner.createdBy).toBe(carol.id);
  });

  it("archives safely, blocks new expenses/invitations, and permits existing settlement resolution", async () => {
    const groupId = await createGroup(alice, `Archive ${runId}`);
    await invite(alice, bob, groupId); await createExpense(alice, groupId, [alice, bob]);
    asUser(alice);
    await redirectTo(actions.archiveGroupFormAction({ error: null }, form([["groupId", groupId]])));
    const before = await db.select().from(expenses).where(eq(expenses.groupId, groupId));
    const rejectedExpense = await actions.createExpenseFormAction({ error: null }, form(expenseFields({ groupId, description: "Archived expense", amount: "10.00", payer: alice, members: [alice, bob] })));
    expect(rejectedExpense.error).toMatch(/archived/i);
    expect(await db.select().from(expenses).where(eq(expenses.groupId, groupId))).toHaveLength(before.length);
    const rejectedInvite = await actions.createInvitationFormAction({ error: null }, form([["groupId", groupId], ["email", "archived@example.test"]]));
    expect(rejectedInvite.error).toMatch(/archived/i);
    await redirectTo(createPayment(bob, alice, groupId, "50.00"));
    const pending = (await db.select().from(settlements).where(and(eq(settlements.groupId, groupId), eq(settlements.status, "pending"))))[0];
    await redirectTo(settleTransition(actions.confirmSettlementFormAction, pending.id, alice));
    expect((await pairwiseBalances(groupId)).ledger.obligations).toEqual([]);
  });

  it("creates a fresh member episode on deliberate rejoin and rejects invitation reuse", async () => {
    const groupId = await createGroup(alice, `Rejoin ${runId}`);
    const originalToken = await invite(alice, bob, groupId);
    asUser(alice);
    await redirectTo(actions.changeGroupMemberRoleFormAction({ error: null }, form([["groupId", groupId], ["userId", bob.id], ["role", "admin"]])));
    asUser(bob);
    await redirectTo(actions.leaveGroupFormAction({ error: null }, form([["groupId", groupId]])), /\/groups(?:\/|;)/);
    asUser(alice);
    const secondToken = await invite(alice, bob, groupId);
    expect(secondToken).not.toBe(originalToken);
    const episodes = await db.select().from(membershipEpisodes).where(and(eq(membershipEpisodes.groupId, groupId), eq(membershipEpisodes.userId, bob.id)));
    expect(episodes).toHaveLength(2); expect(episodes[0].leftAt).toBeTruthy(); expect(episodes[1].leftAt).toBeNull(); expect(episodes[1].role).toBe("member");
    asUser(bob);
    const reused = await actions.acceptInvitationFormAction({ error: null }, form([["token", originalToken]]));
    expect(reused.error).toMatch(/expired or has already been used/i);
  });
});
