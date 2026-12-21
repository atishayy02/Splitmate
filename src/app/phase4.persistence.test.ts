import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const authHarness = vi.hoisted(() => ({
  auth: vi.fn(async () => null as null | { user: { id: string; name: string; email: string } }),
}));
vi.mock("@/auth", () => ({ auth: authHarness.auth }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (location: string) => { const error = new Error("REDIRECT"); Object.assign(error, { digest: `NEXT_REDIRECT;push;${location};307;` }); throw error; } }));

import * as actions from "@/app/actions";
import { db } from "@/db";
import { activityEvents, expenseRevisions, expenses, groupAccountingCutovers, groups, membershipEpisodes, settlements, users } from "@/db/schema";
import { loadLegacyOpeningSnapshot, loadPairwiseLedger } from "@/lib/accounting-db";
import { calculateBalancesFromPairwiseObligations } from "@/lib/finance";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

type TestUser = { id: string; name: string; email: string };
type Field = [string, string];
const databaseName = "splitmate_phase4_20261023";
const runId = process.env.SPLITMATE_PERSISTENCE_RUN_ID ?? `missing-${randomUUID()}`;
const password = "SplitMate-Phase4-Persistence-Test-Only";
let owner: TestUser;
let member: TestUser;
let groupId: string;
let cutoverGroupId: string;

function form(fields: Field[]) { const result = new FormData(); for (const [key, value] of fields) result.append(key, value); return result; }
function asUser(user: TestUser | null) { authHarness.auth.mockResolvedValue(user ? { user: { id: user.id, name: user.name, email: user.email } } : null); }
async function expectRedirect(action: Promise<unknown>, path: RegExp) {
  try { await action; } catch (error) { const digest = (error as { digest?: string }).digest ?? ""; expect(digest).toMatch(/^NEXT_REDIRECT;/); expect(digest).toMatch(path); return; }
  throw new Error("Expected a server-action redirect.");
}
async function createUser(label: string): Promise<TestUser> {
  const email = `phase4-persist-${runId}-${label.toLowerCase()}@example.test`;
  await expectRedirect(actions.signUpFormAction({ error: null }, form([["name", `Phase4 ${label}`], ["email", email], ["password", password]])), /\/login\?created=1/);
  const [user] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.email, email));
  expect(user).toBeTruthy();
  return user;
}
async function createGroup(creator: TestUser, name: string, legacy = false) {
  asUser(creator);
  let digest = "";
  try { await actions.createGroupAction(form([["name", name], ["category", "Trip"], ["description", "Phase 4 persistence verification"]])); }
  catch (error) { digest = (error as { digest?: string }).digest ?? ""; if (!digest) throw error; }
  const id = digest.match(/\/groups\/([0-9a-f-]{36})/i)?.[1];
  expect(id).toBeTruthy();
  if (legacy) await db.update(groups).set({ accountingMode: "legacy", ledgerEpoch: 0 }).where(eq(groups.id, id!));
  return id!;
}
async function acceptInvite(admin: TestUser, invitee: TestUser, group: string) {
  asUser(admin);
  let digest = "";
  try { await actions.createInvitationFormAction({ error: null }, form([["groupId", group], ["email", ""]])); }
  catch (error) { digest = (error as { digest?: string }).digest ?? ""; }
  const url = digest.split(";push;")[1]?.split(";307;")[0];
  const inviteUrl = new URL(url ?? "", "http://localhost").searchParams.get("invite");
  expect(inviteUrl).toBeTruthy();
  const token = new URL(inviteUrl!).pathname.split("/").at(-1)!;
  asUser(invitee);
  await expectRedirect(actions.acceptInvitationFormAction({ error: null }, form([["token", token]])), /\/groups\//);
}
function expenseFields(input: { groupId: string; requestKey?: string; expenseId?: string; description: string; amount: string; payer: TestUser; members: TestUser[] }): Field[] {
  const fields: Field[] = [["groupId", input.groupId], ["description", input.description], ["amount", input.amount], ["category", "Food"], ["splitMethod", "equal"]];
  fields.push(input.expenseId ? ["expenseId", input.expenseId] : ["requestKey", input.requestKey ?? randomUUID()]);
  fields.push(["payerIds", input.payer.id], [`payerAmount_${input.payer.id}`, input.amount]);
  for (const person of input.members) fields.push(["participantIds", person.id]);
  return fields;
}
async function createExpense(creator: TestUser, group: string, members: TestUser[], amount: string, description: string) {
  asUser(creator);
  const fields = expenseFields({ groupId: group, description, amount, payer: creator, members });
  await expectRedirect(actions.createExpenseFormAction({ error: null }, form(fields)), /\/groups\//);
  const requestKey = fields.find(([key]) => key === "requestKey")![1];
  const [expense] = await db.select().from(expenses).where(eq(expenses.requestKey, requestKey));
  expect(expense).toBeTruthy();
  return expense;
}

const dbDescribe = process.env.SPLITMATE_PERSISTENCE_DATABASE === databaseName ? describe : describe.skip;
dbDescribe("Phase 4 persistence seed with real PostgreSQL actions", () => {
  beforeAll(async () => {
    expect(process.env.SPLITMATE_PERSISTENCE_RUN_ID).toBeTruthy();
    expect(process.env.DATABASE_URL).toContain(databaseName);
    const client = (db as unknown as { $client: Pool }).$client;
    const [{ name }] = (await client.query("select current_database() as name")).rows;
    expect(name).toBe(databaseName);
    const [{ count }] = (await client.query("select count(*)::int as count from drizzle.__drizzle_migrations")).rows;
    expect(count).toBe(4);
  });

  it("creates invite, expense revision, confirmed payment and accepted legacy snapshot records for restart reads", async () => {
    owner = await createUser("Owner");
    member = await createUser("Member");
    groupId = await createGroup(owner, `Restart Group ${runId}`);
    await acceptInvite(owner, member, groupId);

    const expense = await createExpense(owner, groupId, [owner, member], "120.00", `Persisted expense ${runId}`);
    asUser(owner);
    const editFields = expenseFields({ groupId, expenseId: expense.id, description: `Edited expense ${runId}`, amount: "140.00", payer: owner, members: [owner, member] });
    await expectRedirect(actions.editExpenseFormAction({ error: null }, form(editFields)), /\/(?:groups|expenses)/);
    expect(await db.select().from(expenseRevisions).where(eq(expenseRevisions.expenseId, expense.id))).toHaveLength(1);

    asUser(member);
    const requestKey = randomUUID();
    await expectRedirect(actions.createSettlementFormAction({ error: null }, form([["groupId", groupId], ["recipientId", owner.id], ["amount", "20.00"], ["requestKey", requestKey], ["method", "upi"]])), /\/groups\//);
    const [payment] = await db.select().from(settlements).where(eq(settlements.requestKey, requestKey));
    expect(payment.status).toBe("pending");
    asUser(owner);
    await expectRedirect(actions.confirmSettlementFormAction({ error: null }, form([["settlementId", payment.id], ["requestKey", randomUUID()]])), /\/groups\//);
    expect((await db.select().from(settlements).where(eq(settlements.id, payment.id)))[0].status).toBe("confirmed");

    cutoverGroupId = await createGroup(owner, `Cutover Group ${runId}`, true);
    await acceptInvite(owner, member, cutoverGroupId);
    await createExpense(owner, cutoverGroupId, [owner, member], "100.00", `Legacy expense ${runId}`);
    asUser(member);
    await expectRedirect(actions.createSettlementFormAction({ error: null }, form([["groupId", cutoverGroupId], ["recipientId", owner.id], ["amount", "20.00"], ["requestKey", randomUUID()], ["method", "cash"]])), /\/groups\//);
    const before = await loadLegacyOpeningSnapshot(db, cutoverGroupId);
    expect(before.memberBalances[owner.id]).toBe(3000);
    asUser(owner);
    await expectRedirect(actions.acceptAccountingCutoverFormAction({ error: null }, form([["groupId", cutoverGroupId], ["snapshotHash", before.hash]])), /\/groups\//);
    const [cutover] = await db.select().from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, cutoverGroupId));
    expect(cutover.sourceReference).toBeTruthy();
    const [cutoverGroup] = await db.select().from(groups).where(eq(groups.id, cutoverGroupId));
    expect(cutoverGroup.accountingMode).toBe("pairwise");
    const ledger = await loadPairwiseLedger(cutoverGroupId, cutoverGroup.ledgerEpoch);
    expect(calculateBalancesFromPairwiseObligations(ledger.obligations, [owner.id, member.id])).toEqual(before.memberBalances);

    const [primaryGroup] = await db.select().from(groups).where(eq(groups.id, groupId));
    const persisted = await db.select().from(activityEvents).where(eq(activityEvents.groupId, groupId));
    const episodes = await db.select().from(membershipEpisodes).where(eq(membershipEpisodes.groupId, groupId));
    expect(primaryGroup.accountingMode).toBe("pairwise");
    expect(persisted.some((event) => event.type === "expense.edited")).toBe(true);
    expect(persisted.some((event) => event.type === "settlement.confirmed")).toBe(true);
    expect(episodes).toHaveLength(2);
  });

  afterAll(async () => { asUser(null); await (db as unknown as { $client: Pool }).$client.end(); });
});
