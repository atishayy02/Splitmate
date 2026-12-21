import Link from "next/link";
import { auth } from "@/auth";
import { db } from "@/db";
import { expensePayers, expenses, expenseShares, groupMembers, groups, users } from "@/db/schema";
import { ExpenseForm } from "@/components/expense-form";
import { and, eq, isNull } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";

export default async function EditExpense({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  const [row] = await db.select({ expense: expenses, group: groups, role: groupMembers.role })
    .from(expenses).innerJoin(groups, eq(groups.id, expenses.groupId)).innerJoin(groupMembers, eq(groupMembers.groupId, expenses.groupId))
    .where(and(eq(expenses.id, id), eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt), isNull(expenses.deletedAt))).limit(1);
  if (!row) notFound();
  if (row.expense.createdBy !== session.user.id && row.role !== "admin") notFound();
  const [members, payers, shares] = await Promise.all([
    db.select({ id: users.id, name: users.name }).from(groupMembers).innerJoin(users, eq(users.id, groupMembers.userId)).where(and(eq(groupMembers.groupId, row.group.id), isNull(groupMembers.leftAt))),
    db.select({ userId: expensePayers.userId, amount: expensePayers.amount }).from(expensePayers).where(eq(expensePayers.expenseId, id)),
    db.select({ userId: expenseShares.userId, amount: expenseShares.amount, method: expenseShares.method, value: expenseShares.value }).from(expenseShares).where(eq(expenseShares.expenseId, id)),
  ]);
  const method = shares[0]?.method ?? "equal";
  return <main className="mx-auto max-w-2xl px-5 py-10"><Link href={`/expenses/${id}`} className="text-sm text-emerald-700">← Expense details</Link>
    <h1 className="mt-6 text-3xl font-bold">Edit expense</h1><p className="mt-2 text-slate-500">Changes are recorded and group balances recalculate from the updated shares.</p>
    <ExpenseForm groupId={row.group.id} members={members} currentUserId={session.user.id} expense={{
      id, groupId: row.group.id, description: row.expense.description, amount: row.expense.amount, category: row.expense.category,
      method, payers, shares,
    }} />
  </main>;
}
