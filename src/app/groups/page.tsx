import Link from "next/link";
import { auth } from "@/auth";
import { db } from "@/db";
import { groupMembers, groups } from "@/db/schema";
import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";

export default async function GroupsPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const rows = await db.select({ id: groups.id, name: groups.name, category: groups.category, currency: groups.currency, archived: groups.archived, leftAt: groupMembers.leftAt })
    .from(groupMembers).innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(eq(groupMembers.userId, session.user.id));
  return <main className="mx-auto max-w-4xl px-5 py-10">
    <Link href="/" className="text-sm text-emerald-700">← Overview</Link>
    <header className="mt-6 flex items-center justify-between gap-4"><div><h1 className="text-3xl font-bold">Your groups</h1><p className="mt-2 text-slate-500">Shared spaces for trips, homes, and events.</p></div><Link href="/groups/new" className="rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white">Create group</Link></header>
    {rows.length ? <div className="mt-7 grid gap-3 sm:grid-cols-2">{rows.map((group) => <Link key={group.id} href={`/groups/${group.id}`} className="rounded-2xl border bg-white p-5 hover:border-emerald-300"><h2 className="font-semibold">{group.name}</h2><p className="mt-2 text-sm text-slate-500">{group.category} · {group.currency}{group.leftAt ? " · Former member" : ""}{group.archived ? " · Archived" : ""}</p></Link>)}</div> : <p className="mt-7 rounded-2xl border border-dashed p-10 text-center text-slate-500">You have not joined any groups yet.</p>}
  </main>;
}
