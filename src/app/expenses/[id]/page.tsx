import Link from "next/link";
import { auth } from "@/auth";
import { db } from "@/db";
import { activityEvents, expensePayers, expenseRevisions, expenses, expenseShares, groupMembers, groups, settlements, users } from "@/db/schema";
import { DeleteExpenseButton } from "@/components/delete-expense-button";
import { formatCurrency } from "@/lib/finance";
import { and, desc, eq, isNull } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";

export default async function ExpenseDetail({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  const [row] = await db.select({ expense: expenses, group: groups, role: groupMembers.role })
    .from(expenses).innerJoin(groups, eq(groups.id, expenses.groupId)).innerJoin(groupMembers, eq(groupMembers.groupId, expenses.groupId))
    .where(and(eq(expenses.id, id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt), isNull(expenses.deletedAt))).limit(1);
  if (!row) notFound();
  const [payers, shares, settlementsForGroup, revisions, activity] = await Promise.all([
    db.select({ name: users.name, amount: expensePayers.amount }).from(expensePayers).innerJoin(users, eq(users.id, expensePayers.userId)).where(eq(expensePayers.expenseId, id)),
    db.select({ name: users.name, amount: expenseShares.amount, method: expenseShares.method, value: expenseShares.value }).from(expenseShares).innerJoin(users, eq(users.id, expenseShares.userId)).where(eq(expenseShares.expenseId, id)),
    db.select({ payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, reversedAt: settlements.reversedAt }).from(settlements).where(eq(settlements.groupId, row.group.id)),
    db.select({ id: expenseRevisions.id, createdAt: expenseRevisions.createdAt, previousVersion: expenseRevisions.previousVersion }).from(expenseRevisions).where(eq(expenseRevisions.expenseId, id)).orderBy(desc(expenseRevisions.createdAt)),
    db.select({ summary: activityEvents.summary, createdAt: activityEvents.createdAt }).from(activityEvents).where(and(eq(activityEvents.entityId, id), eq(activityEvents.groupId, row.group.id))).orderBy(desc(activityEvents.createdAt)),
  ]);
  const canManage = row.expense.createdBy === session.user.id || row.role === "admin";
  const currency = row.expense.currency;
  return <main className="mx-auto max-w-3xl px-5 py-10"><Link href={`/groups/${row.group.id}`} className="text-sm text-emerald-700">← {row.group.name}</Link>
    <header className="mt-6 flex flex-wrap items-start justify-between gap-4"><div><p className="text-sm text-slate-500">{row.expense.category} · {new Date(row.expense.paidAt).toLocaleDateString("en-IN")}</p><h1 className="mt-2 text-3xl font-bold">{row.expense.description}</h1><p className="money mt-3 text-2xl font-bold">{formatCurrency(row.expense.amount, currency)}</p></div>
      {canManage && <div className="flex flex-wrap gap-2"><Link href={`/expenses/${id}/edit`} className="rounded-xl border px-4 py-2 text-sm font-semibold">Edit</Link><DeleteExpenseButton expenseId={id} /></div>}
    </header>
    <div className="mt-8 grid gap-5 md:grid-cols-2">
      <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Paid by</h2><div className="mt-4 space-y-3">{payers.map((payer) => <div key={payer.name} className="flex justify-between text-sm"><span>{payer.name}</span><strong>{formatCurrency(payer.amount, currency)}</strong></div>)}</div></section>
      <section className="rounded-2xl border bg-white p-5"><h2 className="font-semibold">Shares</h2><div className="mt-4 space-y-3">{shares.map((share) => <div key={share.name} className="flex justify-between text-sm"><span>{share.name}<span className="ml-2 text-xs text-slate-400">{share.method}</span></span><strong>{formatCurrency(share.amount, currency)}</strong></div>)}</div></section>
    </div>
    {revisions.length > 0 && <section className="mt-5 rounded-2xl border bg-white p-5"><h2 className="font-semibold">Change history</h2><div className="mt-3 space-y-2 text-sm text-slate-600">{revisions.map((revision) => <p key={revision.id}>Previous version recorded · {new Date(revision.createdAt).toLocaleString("en-IN")}</p>)}</div></section>}
    {activity.length > 0 && <section className="mt-5 rounded-2xl border bg-white p-5"><h2 className="font-semibold">Activity</h2><div className="mt-3 space-y-2 text-sm text-slate-600">{activity.map((event, index) => <p key={`${event.createdAt.toISOString()}-${index}`}>{event.summary} · {new Date(event.createdAt).toLocaleString("en-IN")}</p>)}</div></section>}
    {settlementsForGroup.length > 0 && <p className="mt-5 text-xs text-slate-400">Group balances include recorded settlements, kept separate from expense shares.</p>}
  </main>;
}
