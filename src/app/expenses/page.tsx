import Link from "next/link";
import { auth } from "@/auth";
import { db } from "@/db";
import { expenses, expensePayers, groupMembers, groups, users } from "@/db/schema";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { redirect } from "next/navigation";
import { formatCurrency } from "@/lib/finance";

export default async function Expenses() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const rows = await db.select({ id: expenses.id, description: expenses.description, amount: expenses.amount, currency: expenses.currency, paidAt: expenses.paidAt, groupName: groups.name })
    .from(groupMembers).innerJoin(groups, eq(groups.id, groupMembers.groupId)).innerJoin(expenses, eq(expenses.groupId, groups.id))
    .where(and(eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt), isNull(expenses.deletedAt))).orderBy(desc(expenses.paidAt)).limit(100);
  const payerRows = rows.length ? await db.select({ expenseId: expensePayers.expenseId, name: users.name }).from(expensePayers)
    .innerJoin(users, eq(users.id, expensePayers.userId)).where(inArray(expensePayers.expenseId, rows.map((row) => row.id))) : [];
  const payerNames = new Map<string, string[]>();
  for (const payer of payerRows) payerNames.set(payer.expenseId, [...(payerNames.get(payer.expenseId) ?? []), payer.name]);
  return <main className="mx-auto max-w-4xl px-5 py-10">
    <Link href="/" className="text-sm text-emerald-700">← Overview</Link>
    <header className="mt-6 flex items-center justify-between"><div><h1 className="text-3xl font-bold">All expenses</h1><p className="mt-2 text-slate-500">A history of costs shared in your groups.</p></div><Link href="/expenses/new" className="rounded-xl bg-emerald-700 px-4 py-3 font-semibold text-white">Add expense</Link></header>
    <section className="mt-7 divide-y rounded-2xl border bg-white px-5">{rows.map((expense) => <Link key={expense.id} href={`/expenses/${expense.id}`} className="flex justify-between gap-3 py-5"><div><p className="font-medium">{expense.description}</p><p className="mt-1 text-sm text-slate-500">{expense.groupName} · {(payerNames.get(expense.id) ?? []).join(", ")} paid · {new Date(expense.paidAt).toLocaleDateString("en-IN")}</p></div><strong>{formatCurrency(expense.amount, expense.currency)}</strong></Link>)}{!rows.length && <p className="py-12 text-center text-sm text-slate-500">No expenses yet. Add one from a group.</p>}</section>
  </main>;
}
