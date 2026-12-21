import Link from "next/link";
import { randomUUID } from "node:crypto";
import { auth } from "@/auth";
import {
  acceptAccountingCutoverFormAction, archiveGroupFormAction, cancelSettlementFormAction,
  changeGroupMemberRoleFormAction, confirmSettlementFormAction, createInvitationFormAction,
  createSettlementFormAction, disputeSettlementFormAction, leaveGroupFormAction,
  removeGroupMemberFormAction, reverseConfirmedSettlementFormAction, reverseSettlementFormAction,
  revokeInvitationFormAction, transferGroupOwnershipFormAction,
} from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { db } from "@/db";
import { loadLegacyOpeningSnapshot, loadPairwiseLedger } from "@/lib/accounting-db";
import { activityEvents, expensePayers, expenseShares, expenses, groupAccountingCutovers, groupMembers, groups, invitations, settlements, users } from "@/db/schema";
import { calculateBalancesAfterSettlements, calculateBalancesFromPairwiseObligations, calculateSuggestedSettlements, formatCurrency } from "@/lib/finance";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notFound, redirect } from "next/navigation";

export default async function GroupPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ invite?: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const [row] = await db.select({ group: groups, role: groupMembers.role, leftAt: groupMembers.leftAt })
    .from(groups).innerJoin(groupMembers, eq(groupMembers.groupId, groups.id))
    .where(and(eq(groups.id, id), eq(groupMembers.userId, session.user.id))).limit(1);
  if (!row) notFound();
  const group = row.group;
  const isActive = !row.leftAt;
  const isAdmin = isActive && row.role === "admin";
  const [allMembers, expenseRows, settlementRows, events, inviteRows, acceptedCutover] = await Promise.all([
    db.select({ id: users.id, name: users.name, role: groupMembers.role, leftAt: groupMembers.leftAt }).from(groupMembers).innerJoin(users, eq(users.id, groupMembers.userId)).where(eq(groupMembers.groupId, id)),
    db.select({ id: expenses.id, description: expenses.description, amount: expenses.amount, category: expenses.category, currency: expenses.currency, paidAt: expenses.paidAt, ledgerEpoch: expenses.ledgerEpoch })
      .from(expenses).where(and(eq(expenses.groupId, id), isNull(expenses.deletedAt))).orderBy(desc(expenses.paidAt)),
    db.select({ id: settlements.id, payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, method: settlements.method, settledAt: settlements.settledAt, createdAt: settlements.createdAt, reversedAt: settlements.reversedAt, status: settlements.status })
      .from(settlements).where(eq(settlements.groupId, id)).orderBy(desc(settlements.createdAt)),
    db.select().from(activityEvents).where(eq(activityEvents.groupId, id)).orderBy(desc(activityEvents.createdAt)).limit(20),
    isAdmin && !group.archived ? db.select().from(invitations).where(and(eq(invitations.groupId, id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt))).orderBy(desc(invitations.createdAt)) : Promise.resolve([]),
    db.select().from(groupAccountingCutovers).where(eq(groupAccountingCutovers.groupId, id)).limit(1),
  ]);
  const memberIds = allMembers.map((member) => member.id);
  const membersById = new Map(allMembers.map((member) => [member.id, member.name]));
  const activeMembers = allMembers.filter((member) => !member.leftAt);
  let balances: Record<string, number>;
  let suggestions: { from: string; to: string; amount: number }[];
  if (group.accountingMode === "pairwise") {
    const ledger = await loadPairwiseLedger(id, group.ledgerEpoch);
    balances = calculateBalancesFromPairwiseObligations(ledger.obligations, memberIds);
    suggestions = ledger.obligations;
  } else {
    const expenseRowsForLegacy = expenseRows.filter((expense) => group.ledgerEpoch === 0 || expense.ledgerEpoch === group.ledgerEpoch);
    const expenseIds = expenseRowsForLegacy.map((expense) => expense.id);
    const [payers, shares] = expenseIds.length ? await Promise.all([
      db.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(inArray(expensePayers.expenseId, expenseIds)),
      db.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount }).from(expenseShares).where(inArray(expenseShares.expenseId, expenseIds)),
    ]) : [[], []];
    const financialExpenses = expenseRowsForLegacy.map((expense) => ({
      payers: payers.filter((item) => item.expenseId === expense.id).map((item) => ({ memberId: item.userId, amount: item.amount })),
      shares: Object.fromEntries(shares.filter((item) => item.expenseId === expense.id).map((item) => [item.userId, item.amount])),
    }));
    balances = calculateBalancesAfterSettlements(financialExpenses, settlementRows.filter((item) => item.status === "legacy" || group.ledgerEpoch === 0), memberIds);
    suggestions = calculateSuggestedSettlements(balances);
  }
  const payer = alias(users, "settlement_payer");
  const recipient = alias(users, "settlement_recipient");
  const settlementHistory = settlementRows.length ? await db.select({
    id: settlements.id, payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount,
    method: settlements.method, settledAt: settlements.settledAt, createdAt: settlements.createdAt, reversedAt: settlements.reversedAt,
    status: settlements.status, payerName: payer.name, recipientName: recipient.name,
  }).from(settlements).innerJoin(payer, eq(payer.id, settlements.payerId)).innerJoin(recipient, eq(recipient.id, settlements.recipientId))
    .where(eq(settlements.groupId, id)).orderBy(desc(settlements.createdAt)) : [];
  const preview = isAdmin && group.accountingMode === "legacy" ? await loadLegacyOpeningSnapshot(db, id) : null;
  const inviteUrl = query.invite && isAdmin ? query.invite : "";
  const statusText: Record<string, string> = { legacy: "Legacy group-net payment", pending: "Pending recipient confirmation", confirmed: "Confirmed", disputed: "Disputed — not counted as paid", cancelled: "Cancelled", reversed: "Reversed" };

  return <main className="mx-auto max-w-5xl px-5 py-10"><Link href="/groups" className="text-sm text-emerald-700">← Groups</Link>
    <header className="mt-6 flex flex-wrap items-start justify-between gap-4"><div><p className="text-sm text-slate-500">{group.category} · {group.currency}{group.archived ? " · Archived" : ""}</p><h1 className="mt-2 text-3xl font-bold">{group.name}</h1><p className="mt-2 text-sm text-slate-500">{activeMembers.length} active member{activeMembers.length === 1 ? "" : "s"} · {group.accountingMode === "pairwise" ? "Pairwise accounting" : "Legacy group-net accounting"}</p></div>
      {isActive && !group.archived && <Link href={`/expenses/new?group=${id}`} className="rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white">Add expense</Link>}</header>
    {group.description && <p className="mt-5 text-slate-600">{group.description}</p>}
    {!isActive && <p className="mt-5 rounded-xl bg-amber-50 p-4 text-sm text-amber-900">You are an inactive former member. Historical balances remain available, and you can confirm or resolve legitimate payments involving you.</p>}
    {group.archived && <p className="mt-5 rounded-xl bg-slate-100 p-4 text-sm text-slate-700">This group is archived. New expenses, invitations, and members are disabled; final settlements and history remain available.</p>}

    {preview && <section className="mt-6 rounded-2xl border border-amber-300 bg-amber-50 p-5"><h2 className="font-semibold">Review opening balances before pairwise cutover</h2><p className="mt-2 text-sm text-amber-950">Legacy expenses and settlements remain unchanged as history. They will be excluded together after acceptance. The accepted snapshot becomes the opening pairwise obligations, so acceptance itself does not move balances.</p>
      <div className="mt-4 grid gap-2 sm:grid-cols-2">{allMembers.map((member) => { const amount = preview.memberBalances[member.id] ?? 0; return <div key={member.id} className="flex justify-between rounded-lg bg-white/80 p-3 text-sm"><span>{member.name}{member.leftAt ? " · former member" : ""}</span><strong>{amount > 0 ? `Owed ${formatCurrency(amount, group.currency)}` : amount < 0 ? `Owes ${formatCurrency(-amount, group.currency)}` : "Settled"}</strong></div>; })}</div>
      <h3 className="mt-4 text-sm font-semibold">Proposed pairwise opening obligations</h3>{preview.obligations.length ? <ul className="mt-2 space-y-1 text-sm">{preview.obligations.map((entry) => <li key={`${entry.from}-${entry.to}`}>{membersById.get(entry.from) ?? "Former member"} owes {membersById.get(entry.to) ?? "Former member"} {formatCurrency(entry.amount, group.currency)}</li>)}</ul> : <p className="mt-2 text-sm">No opening obligations. This matches the current legacy net balance.</p>}
      <p className="mt-3 text-xs text-amber-900">Snapshot references {preview.sourceExpenseIds.length} active historical expense(s) and {preview.sourceSettlementIds.length} historical settlement(s). Legacy payments are not treated as recipient-confirmed pairwise payments.</p>
      <ActionForm action={acceptAccountingCutoverFormAction} className="mt-4"><input type="hidden" name="groupId" value={id} /><input type="hidden" name="snapshotHash" value={preview.hash} /><button className="rounded-lg bg-amber-900 px-4 py-3 text-sm font-semibold text-white">Accept opening balances and enable pairwise payments</button></ActionForm>
    </section>}
    {acceptedCutover[0] && <p className="mt-5 rounded-xl bg-emerald-50 p-4 text-sm text-emerald-900">Pairwise accounting began on {new Date(acceptedCutover[0].acceptedAt).toLocaleString("en-IN")} after admin reconciliation.</p>}
    {inviteUrl && <section className="mt-6 rounded-2xl border border-emerald-200 bg-emerald-50 p-5"><h2 className="font-semibold">Invitation link created</h2><p className="mt-1 text-xs text-emerald-900">This link works for seven days. Anyone with it can join unless it was addressed to a specific account.</p><input readOnly value={inviteUrl} className="mt-3 w-full rounded-lg border bg-white p-3 text-sm" /></section>}

    <div className="mt-8 grid gap-6 lg:grid-cols-[1.35fr_1fr]">
      <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Member balances</h2><div className="mt-4 divide-y">{allMembers.map((member) => { const amount = balances[member.id] ?? 0; return <div key={member.id} className="flex items-center justify-between gap-3 py-3 text-sm"><span>{member.name}{member.id === session.user.id ? " (you)" : ""}{member.leftAt ? " · inactive" : ""}</span><strong className={amount > 0 ? "text-emerald-700" : amount < 0 ? "text-rose-700" : "text-slate-500"}>{amount > 0 ? `Owed ${formatCurrency(amount, group.currency)}` : amount < 0 ? `Owes ${formatCurrency(-amount, group.currency)}` : "Settled"}</strong></div>; })}</div>
        <p className="mt-3 text-xs text-slate-500">{group.accountingMode === "pairwise" ? "Only confirmed pairwise payments reduce balances. Pending payments reserve capacity but remain unpaid until confirmed." : "Balances use the existing legacy group-net ledger until an admin accepts a cutover snapshot."}</p></section>
      <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Pairwise obligations</h2><p className="mt-1 text-xs text-slate-500">Payments are recorded between the named debtor and creditor.</p>
        {suggestions.length ? <div className="mt-4 space-y-3">{suggestions.map((transfer) => <div key={`${transfer.from}-${transfer.to}`} className="rounded-xl bg-slate-50 p-3 text-sm"><strong>{membersById.get(transfer.from) ?? "Former member"}</strong> owes <strong>{membersById.get(transfer.to) ?? "Former member"}</strong><p className="mt-1 font-semibold">{formatCurrency(transfer.amount, group.currency)}</p>
          {transfer.from === session.user.id && <ActionForm action={createSettlementFormAction} className="mt-3 space-y-3 border-t pt-3"><input type="hidden" name="groupId" value={id} /><input type="hidden" name="recipientId" value={transfer.to} /><input type="hidden" name="requestKey" value={randomUUID()} /><input name="amount" type="number" min="0.01" max={(transfer.amount / 100).toFixed(2)} step="0.01" required placeholder="Amount paid" className="w-full rounded-lg border p-3" /><div className="grid grid-cols-2 gap-2"><select name="method" className="rounded-lg border bg-white p-3 text-sm"><option value="upi">UPI</option><option value="cash">Cash</option><option value="bank">Bank transfer</option><option value="card">Card</option><option value="other">Other</option></select><input name="reference" maxLength={120} placeholder="Reference (optional)" className="min-w-0 rounded-lg border p-3 text-sm" /></div><input name="note" maxLength={500} placeholder="Note (optional)" className="w-full rounded-lg border p-3 text-sm" /><button className="w-full rounded-lg bg-emerald-700 p-3 text-sm font-semibold text-white">{group.accountingMode === "pairwise" ? "Propose payment for recipient confirmation" : "Record legacy group payment"}</button></ActionForm>}
        </div>)}</div> : <p className="mt-4 text-sm text-slate-500">Everyone is settled up.</p>}
      </section>
    </div>

    <div className="mt-6 grid gap-6 lg:grid-cols-[1.35fr_1fr]">
      <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Expense history</h2>{expenseRows.length ? <div className="mt-3 divide-y">{expenseRows.map((expense) => <Link key={expense.id} href={`/expenses/${expense.id}`} className="flex justify-between gap-3 py-4"><div><p className="font-medium">{expense.description}</p><p className="mt-1 text-xs text-slate-500">{expense.category} · {new Date(expense.paidAt).toLocaleDateString("en-IN")}{group.accountingMode === "pairwise" && expense.ledgerEpoch !== group.ledgerEpoch ? " · legacy history" : ""}</p></div><strong>{formatCurrency(expense.amount, expense.currency)}</strong></Link>)}</div> : <p className="py-10 text-sm text-slate-500">No expenses here yet.</p>}</section>
      <div className="space-y-6">
        <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Members</h2><div className="mt-4 space-y-3">{allMembers.map((member) => <div key={member.id} className="rounded-lg border-b pb-3 text-sm last:border-0"><div className="flex items-center gap-3"><span className="grid size-8 place-items-center rounded-full bg-emerald-50 font-semibold text-emerald-800">{member.name[0]?.toUpperCase()}</span><span>{member.name}{member.id === session.user.id ? " · You" : ""}{member.leftAt ? " · inactive" : ""} · {member.role}</span></div>
            {isAdmin && !group.archived && !member.leftAt && member.id !== session.user.id && <div className="mt-2 flex flex-wrap gap-2"><ActionForm action={changeGroupMemberRoleFormAction}><input type="hidden" name="groupId" value={id} /><input type="hidden" name="userId" value={member.id} /><input type="hidden" name="role" value={member.role === "admin" ? "member" : "admin"} /><button className="rounded border px-2 py-1 text-xs">{member.role === "admin" ? "Make member" : "Make admin"}</button></ActionForm><ActionForm action={transferGroupOwnershipFormAction}><input type="hidden" name="groupId" value={id} /><input type="hidden" name="userId" value={member.id} /><button className="rounded border px-2 py-1 text-xs">Transfer ownership</button></ActionForm><ActionForm action={removeGroupMemberFormAction} className="flex gap-1"><input type="hidden" name="groupId" value={id} /><input type="hidden" name="userId" value={member.id} /><input name="reason" required minLength={3} maxLength={500} placeholder="Removal reason" className="w-28 rounded border px-2 py-1 text-xs" /><button className="rounded border border-rose-300 px-2 py-1 text-xs text-rose-700">Remove</button></ActionForm></div>}
          </div>)}</div>
          {isAdmin && !group.archived && <ActionForm action={createInvitationFormAction} className="mt-5 space-y-3 border-t pt-4"><input type="hidden" name="groupId" value={id} /><label className="block text-sm font-medium">Invite by email <span className="font-normal text-slate-400">(optional)</span><input name="email" type="email" placeholder="friend@example.com" className="mt-2 w-full rounded-lg border p-3" /></label><button className="w-full rounded-lg border border-emerald-700 p-3 text-sm font-semibold text-emerald-800">Create invitation link</button></ActionForm>}
          {isActive && <ActionForm action={leaveGroupFormAction} className="mt-4 border-t pt-4"><input type="hidden" name="groupId" value={id} /><button className="text-sm text-rose-700">Leave group</button>{group.createdBy === session.user.id && !group.archived && <p className="mt-1 text-xs text-slate-500">Transfer ownership or archive this group before leaving.</p>}</ActionForm>}
          {isAdmin && !group.archived && <ActionForm action={archiveGroupFormAction} className="mt-4 border-t pt-4"><input type="hidden" name="groupId" value={id} /><button className="text-sm text-rose-700">Archive group</button><p className="mt-1 text-xs text-slate-500">Final settlement confirmation and corrections remain available.</p></ActionForm>}
        </section>
        {isAdmin && inviteRows.length > 0 && <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Open invitations</h2><div className="mt-3 space-y-3">{inviteRows.map((invite) => <div key={invite.id} className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 text-sm"><span className="min-w-0 truncate">{invite.email || "Open invitation"} · expires {new Date(invite.expiresAt).toLocaleDateString("en-IN")}</span><ActionForm action={revokeInvitationFormAction}><input type="hidden" name="invitationId" value={invite.id} /><button className="shrink-0 text-rose-700">Revoke</button></ActionForm></div>)}</div></section>}
        <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Settlement history</h2>{settlementHistory.length ? <div className="mt-4 space-y-4">{settlementHistory.map((item) => <div key={item.id} className="border-b pb-3 last:border-0"><p className="text-sm"><strong>{item.payerName}</strong> → <strong>{item.recipientName}</strong> · {formatCurrency(item.amount, group.currency)}</p><p className="mt-1 text-xs text-slate-500">{statusText[item.status] ?? item.status} · {item.method.toUpperCase()} · {new Date(item.createdAt).toLocaleDateString("en-IN")}</p>
          {item.status === "pending" && item.recipientId === session.user.id && <div className="mt-2 flex flex-wrap gap-2"><ActionForm action={confirmSettlementFormAction}><input type="hidden" name="settlementId" value={item.id} /><input type="hidden" name="requestKey" value={randomUUID()} /><button className="rounded bg-emerald-700 px-3 py-2 text-xs font-semibold text-white">Confirm received</button></ActionForm><ActionForm action={disputeSettlementFormAction} className="flex gap-1"><input type="hidden" name="settlementId" value={item.id} /><input type="hidden" name="requestKey" value={randomUUID()} /><input name="note" maxLength={500} placeholder="Dispute reason" className="w-32 rounded border px-2 text-xs" /><button className="rounded border px-3 py-2 text-xs text-rose-700">Dispute</button></ActionForm></div>}
          {item.status === "pending" && item.payerId === session.user.id && <ActionForm action={cancelSettlementFormAction} className="mt-2"><input type="hidden" name="settlementId" value={item.id} /><input type="hidden" name="requestKey" value={randomUUID()} /><button className="text-xs text-rose-700">Cancel pending payment</button></ActionForm>}
          {item.status === "confirmed" && (item.payerId === session.user.id || item.recipientId === session.user.id || isAdmin) && <ActionForm action={reverseConfirmedSettlementFormAction} className="mt-2 flex gap-2"><input type="hidden" name="settlementId" value={item.id} /><input type="hidden" name="requestKey" value={randomUUID()} /><input name="note" required minLength={3} maxLength={500} placeholder="Correction reason" className="min-w-0 rounded border p-2 text-xs" /><button className="text-xs text-rose-700">Reverse with reason</button></ActionForm>}
          {item.status === "legacy" && !item.reversedAt && (isAdmin || item.payerId === session.user.id) && <ActionForm action={reverseSettlementFormAction} className="mt-2 flex gap-2"><input type="hidden" name="settlementId" value={item.id} /><input name="note" required minLength={3} maxLength={500} placeholder="Correction reason" className="min-w-0 rounded border p-2 text-xs" /><button className="text-xs text-rose-700">Reverse legacy payment</button></ActionForm>}
        </div>)}</div> : <p className="mt-4 text-sm text-slate-500">No payments recorded.</p>}</section>
        <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Activity</h2>{events.length ? <div className="mt-4 space-y-3">{events.map((event) => <p key={event.id} className="text-sm text-slate-600">{event.summary}<span className="mt-1 block text-xs text-slate-400">{new Date(event.createdAt).toLocaleString("en-IN")}</span></p>)}</div> : <p className="mt-4 text-sm text-slate-500">Activity will appear as the group is used.</p>}</section>
      </div>
    </div>
  </main>;
}
