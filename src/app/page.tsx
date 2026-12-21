import Link from "next/link";
import { auth } from "@/auth";
import { db } from "@/db";
import { expenses, expensePayers, expenseShares, groupMembers, groups, settlements, users } from "@/db/schema";
import { loadPairwiseLedger } from "@/lib/accounting-db";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { calculateBalancesAfterSettlements, calculateBalancesFromPairwiseObligations, formatCurrency } from "@/lib/finance";
import { redirect } from "next/navigation";
import { ArrowDownLeft, ArrowUpRight, HandCoins, LayoutDashboard, Plus, ReceiptText, Users } from "lucide-react";

const desktopNavigation = [
  { icon: LayoutDashboard, label: "Overview", href: "/" },
  { icon: Users, label: "Groups", href: "/groups" },
  { icon: ReceiptText, label: "All expenses", href: "/expenses" },
  { icon: HandCoins, label: "Settle up", href: "/groups" },
];
const mobileNavigation = [
  { icon: LayoutDashboard, label: "Home", href: "/" },
  { icon: Users, label: "Groups", href: "/groups" },
  { icon: Plus, label: "Add", href: "/expenses/new" },
  { icon: ReceiptText, label: "Activity", href: "/expenses" },
];

export default async function Home() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const myGroups = await db.select({ id: groups.id, name: groups.name, category: groups.category, currency: groups.currency, accountingMode: groups.accountingMode, ledgerEpoch: groups.ledgerEpoch })
    .from(groupMembers).innerJoin(groups, eq(groups.id, groupMembers.groupId)).where(and(eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt)));
  const groupIds = myGroups.map((group) => group.id);
  const recent = groupIds.length ? await db.select({
    id: expenses.id, description: expenses.description, amount: expenses.amount, currency: expenses.currency,
    paidAt: expenses.paidAt, groupName: groups.name,
  }).from(expenses).innerJoin(groups, eq(groups.id, expenses.groupId)).where(and(inArray(expenses.groupId, groupIds), isNull(expenses.deletedAt)))
    .orderBy(desc(expenses.paidAt)).limit(6) : [];
  const recentPayers = recent.length ? await db.select({ expenseId: expensePayers.expenseId, name: users.name }).from(expensePayers)
    .innerJoin(users, eq(users.id, expensePayers.userId)).where(inArray(expensePayers.expenseId, recent.map((expense) => expense.id))) : [];
  const payerNames = new Map<string, string[]>();
  for (const payer of recentPayers) payerNames.set(payer.expenseId, [...(payerNames.get(payer.expenseId) ?? []), payer.name]);
  const recentShares = recent.length ? await db.select({ expenseId: expenseShares.expenseId, amount: expenseShares.amount })
    .from(expenseShares).where(and(inArray(expenseShares.expenseId, recent.map((expense) => expense.id)), eq(expenseShares.userId, session.user.id))) : [];
  const shareByExpense = new Map(recentShares.map((share) => [share.expenseId, share.amount]));
  const allExpenses = groupIds.length ? await db.select({ id: expenses.id, groupId: expenses.groupId, ledgerEpoch: expenses.ledgerEpoch }).from(expenses).where(and(inArray(expenses.groupId, groupIds), isNull(expenses.deletedAt))) : [];
  const expenseIds = allExpenses.map((expense) => expense.id);
  const shares = expenseIds.length ? await db.select({ expenseId: expenseShares.expenseId, userId: expenseShares.userId, amount: expenseShares.amount })
    .from(expenseShares).where(inArray(expenseShares.expenseId, expenseIds)) : [];
  const payers = expenseIds.length ? await db.select({ expenseId: expensePayers.expenseId, userId: expensePayers.userId, amount: expensePayers.amount })
    .from(expensePayers).where(inArray(expensePayers.expenseId, expenseIds)) : [];
  const settlementRows = groupIds.length ? await db.select({ groupId: settlements.groupId, payerId: settlements.payerId, recipientId: settlements.recipientId, amount: settlements.amount, reversedAt: settlements.reversedAt, status: settlements.status, ledgerEpoch: settlements.ledgerEpoch })
    .from(settlements).where(inArray(settlements.groupId, groupIds)) : [];
  const balancesByGroup: Record<string, Record<string, number>> = {};
  const memberships = groupIds.length ? await db.select({ groupId: groupMembers.groupId, userId: groupMembers.userId })
    .from(groupMembers).where(inArray(groupMembers.groupId, groupIds)) : [];
  for (const groupId of groupIds) {
    const group = myGroups.find((item) => item.id === groupId)!;
    if (group.accountingMode === "pairwise") {
      const ledger = await loadPairwiseLedger(groupId, group.ledgerEpoch);
      balancesByGroup[groupId] = calculateBalancesFromPairwiseObligations(ledger.obligations, memberships.filter((member) => member.groupId === groupId).map((member) => member.userId));
      continue;
    }
    const groupExpenses = allExpenses.filter((expense) => expense.groupId === groupId && (group.ledgerEpoch === 0 || expense.ledgerEpoch === group.ledgerEpoch)).map((expense) => ({
      payers: payers.filter((row) => row.expenseId === expense.id).map((row) => ({ memberId: row.userId, amount: row.amount })),
      shares: Object.fromEntries(shares.filter((row) => row.expenseId === expense.id).map((row) => [row.userId, row.amount])),
    }));
    balancesByGroup[groupId] = calculateBalancesAfterSettlements(
      groupExpenses,
      settlementRows.filter((settlement) => settlement.groupId === groupId && (group.ledgerEpoch === 0 || settlement.status === "legacy")),
      memberships.filter((member) => member.groupId === groupId).map((member) => member.userId),
    );
  }
  const userId = session.user.id;
  const owed = Object.values(balancesByGroup).reduce((sum, balance) => sum + Math.max(0, -(balance[userId] ?? 0)), 0);
  const receivable = Object.values(balancesByGroup).reduce((sum, balance) => sum + Math.max(0, balance[userId] ?? 0), 0);
  const net = receivable - owed;

  return <div className="min-h-screen md:flex">
    <aside className="hidden w-64 shrink-0 border-r border-[var(--line)] bg-white p-6 md:flex md:flex-col">
      <Link href="/" className="mb-10 flex items-center gap-3 text-xl font-bold"><span className="grid size-10 place-items-center rounded-xl bg-emerald-100 text-emerald-700">S</span>SplitMate</Link>
      <nav className="space-y-2 text-sm">{desktopNavigation.map(({ icon: Icon, label, href }) => <Link key={label} href={href} className="flex items-center gap-3 rounded-xl px-3 py-3 text-slate-600 hover:bg-emerald-50 hover:text-emerald-800"><Icon size={18} />{label}</Link>)}</nav>
      <div className="mt-auto border-t pt-4"><p className="truncate text-sm font-semibold">{session.user.name}</p><p className="truncate text-xs text-slate-500">{session.user.email}</p>
      </div>
    </aside>
    <main className="mx-auto w-full max-w-6xl px-5 py-6 pb-24 md:px-10 md:py-10">
      <header className="flex items-center justify-between"><div><p className="text-sm text-slate-500">Your shared spending at a glance</p><h1 className="mt-1 text-3xl font-bold tracking-tight">Overview</h1></div>
        <Link href="/expenses/new" className="flex items-center gap-2 rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-800"><Plus size={18} />Add expense</Link>
      </header>
      <div className="mt-8 grid gap-4 md:grid-cols-3"><Summary title="You owe" value={formatCurrency(owed)} icon={<ArrowUpRight size={18} />} tone="red" /><Summary title="Owed to you" value={formatCurrency(receivable)} icon={<ArrowDownLeft size={18} />} tone="green" /><Summary title="Net balance" value={formatCurrency(net)} icon={<HandCoins size={18} />} tone="neutral" /></div>
      {!myGroups.length ? <section className="mt-8 rounded-3xl border border-dashed border-emerald-300 bg-white px-6 py-14 text-center">
        <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-emerald-50 text-emerald-700"><Users /></div><h2 className="mt-5 text-xl font-semibold">Start sharing expenses</h2>
        <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-500">Create a group for your home, trip, or event. SplitMate keeps track of shared costs and works out who owes whom.</p>
        <Link href="/groups/new" className="mt-6 inline-flex rounded-xl bg-emerald-700 px-5 py-3 font-semibold text-white">Create your first group</Link>
      </section> : <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_1.4fr]">
        <section className="rounded-2xl border border-[var(--line)] bg-white p-5"><div className="flex items-center justify-between"><h2 className="font-semibold">Your groups</h2><Link className="text-sm font-medium text-emerald-700" href="/groups">See all</Link></div>
          <div className="mt-4 space-y-3">{myGroups.map((group) => <Link href={`/groups/${group.id}`} key={group.id} className="flex items-center justify-between rounded-xl border border-slate-100 p-4 hover:bg-slate-50"><div><p className="font-medium">{group.name}</p><p className="mt-1 text-xs text-slate-500">{group.category}</p></div><span className="text-sm text-slate-500">{group.currency}</span></Link>)}</div>
          <Link href="/groups/new" className="mt-4 flex items-center gap-2 text-sm font-semibold text-emerald-700"><Plus size={16} />Create a group</Link>
        </section>
        <section className="rounded-2xl border border-[var(--line)] bg-white p-5"><div className="flex items-center justify-between"><h2 className="font-semibold">Recent expenses</h2><Link className="text-sm font-medium text-emerald-700" href="/expenses">All expenses</Link></div>
          {recent.length ? <div className="mt-4 divide-y divide-slate-100">{recent.map((expense) => <Link href={`/expenses/${expense.id}`} key={expense.id} className="flex items-center justify-between gap-3 py-4"><div className="flex min-w-0 items-center gap-3"><div className="grid size-10 shrink-0 place-items-center rounded-xl bg-slate-50 text-slate-500"><ReceiptText size={18} /></div><div className="min-w-0"><p className="truncate font-medium">{expense.description}</p><p className="truncate text-xs text-slate-500">{expense.groupName} · {(payerNames.get(expense.id) ?? []).join(", ")} paid · your share {formatCurrency(shareByExpense.get(expense.id) ?? 0, expense.currency)}</p></div></div><strong className="money shrink-0 text-sm">{formatCurrency(expense.amount, expense.currency)}</strong></Link>)}</div> : <p className="py-12 text-center text-sm text-slate-500">No expenses recorded yet.</p>}
        </section>
      </div>}
      <nav className="fixed inset-x-0 bottom-0 z-10 flex justify-around border-t bg-white p-2 md:hidden">{mobileNavigation.map(({ icon: Icon, label, href }) => <Link key={label} href={href} className="flex flex-col items-center gap-1 p-2 text-xs text-slate-600"><Icon size={19} />{label}</Link>)}</nav>
    </main>
  </div>;
}

function Summary({ title, value, icon, tone }: { title: string; value: string; icon: React.ReactNode; tone: string }) {
  return <div className="rounded-2xl border border-[var(--line)] bg-white p-5"><div className="flex items-center justify-between text-sm text-slate-500"><span>{title}</span>
    <span className={`grid size-9 place-items-center rounded-xl ${tone === "green" ? "bg-emerald-50 text-emerald-700" : tone === "red" ? "bg-rose-50 text-rose-600" : "bg-slate-100 text-slate-600"}`}>{icon}</span></div><p className="money mt-5 text-2xl font-bold">{value}</p></div>;
}
