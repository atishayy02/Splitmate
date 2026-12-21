import Link from "next/link";
import { randomUUID } from "node:crypto";
import { auth } from "@/auth";
import { db } from "@/db";
import { groupMembers, groups, users } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { redirect } from "next/navigation";
import { ExpenseForm } from "@/components/expense-form";

export default async function NewExpense({ searchParams }: { searchParams: Promise<{ group?: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const query = await searchParams;
  const userGroups = await db.select({ id: groups.id, name: groups.name, archived: groups.archived }).from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId)).where(and(eq(groupMembers.userId, session.user.id), isNull(groupMembers.leftAt), eq(groups.archived, false)));
  if (!userGroups.length) return <main className="mx-auto max-w-xl px-5 py-10"><h1 className="text-3xl font-bold">Add an expense</h1><p className="mt-2 text-slate-500">Create a group before recording a shared cost.</p><Link className="mt-5 inline-block rounded-xl bg-emerald-700 px-5 py-3 text-white" href="/groups/new">Create a group</Link></main>;
  if (!query.group) return <main className="mx-auto max-w-xl px-5 py-10"><Link href="/" className="text-sm text-emerald-700">← Overview</Link><h1 className="mt-6 text-3xl font-bold">Choose a group</h1><p className="mt-2 text-slate-500">Pick where this expense belongs.</p><div className="mt-6 space-y-3">{userGroups.map((group) => <Link key={group.id} href={`/expenses/new?group=${group.id}`} className="block rounded-xl border bg-white p-4 font-medium hover:border-emerald-300">{group.name}</Link>)}</div></main>;
  const [group] = userGroups.filter((item) => item.id === query.group);
  if (!group) redirect("/expenses/new");
  const members = await db.select({ id: users.id, name: users.name }).from(groupMembers)
    .innerJoin(users, eq(users.id, groupMembers.userId)).where(and(eq(groupMembers.groupId, group.id), isNull(groupMembers.leftAt)));
  return <main className="mx-auto max-w-2xl px-5 py-10"><Link href={`/groups/${group.id}`} className="text-sm text-emerald-700">← {group.name}</Link>
    <h1 className="mt-6 text-3xl font-bold">Add an expense</h1><p className="mt-2 text-slate-500">Record what was paid and how the group shares it.</p>
    <ExpenseForm groupId={group.id} members={members} currentUserId={session.user.id} requestKey={randomUUID()} />
  </main>;
}
