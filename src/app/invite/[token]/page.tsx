import Link from "next/link";
import { createHash } from "node:crypto";
import { acceptInvitationFormAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { auth } from "@/auth";
import { db } from "@/db";
import { groups, invitations } from "@/db/schema";
import { and, eq, gt, isNull } from "drizzle-orm";

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const session = await auth();
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const [invite] = await db.select({ invite: invitations, group: groups }).from(invitations)
    .innerJoin(groups, eq(groups.id, invitations.groupId))
    .where(and(eq(invitations.tokenHash, tokenHash), gt(invitations.expiresAt, new Date()), isNull(invitations.acceptedAt), isNull(invitations.revokedAt))).limit(1);
  return <main className="grid min-h-screen place-items-center px-5 py-12"><section className="w-full max-w-md rounded-3xl border border-[var(--line)] bg-white p-8 text-center shadow-sm">
    <Link href="/" className="mx-auto flex w-fit items-center gap-3 text-xl font-bold"><span className="grid size-10 place-items-center rounded-xl bg-emerald-100 text-emerald-700">S</span>SplitMate</Link>
    {invite ? <><h1 className="mt-8 text-2xl font-bold">Join {invite.group.name}</h1><p className="mt-2 text-sm text-slate-500">You have been invited to share expenses with this group.</p>
      {session?.user?.id ? invite.invite.email && invite.invite.email.toLowerCase() !== session.user.email?.toLowerCase() ? <p className="mt-5 rounded-xl bg-amber-50 p-4 text-sm text-amber-900">This link is for {invite.invite.email}. Sign in with that email address to join.</p> : <ActionForm action={acceptInvitationFormAction} className="mt-6"><input type="hidden" name="token" value={token} /><button className="w-full rounded-xl bg-emerald-700 p-3 font-semibold text-white">Accept invitation</button></ActionForm>
        : <Link href={`/login?callbackUrl=${encodeURIComponent(`/invite/${token}`)}`} className="mt-6 block rounded-xl bg-emerald-700 p-3 font-semibold text-white">Sign in to accept</Link>}
      <p className="mt-5 text-xs text-slate-400">Invitation expires {new Date(invite.invite.expiresAt).toLocaleString("en-IN")}.</p>
    </> : <><h1 className="mt-8 text-2xl font-bold">Invitation unavailable</h1><p className="mt-2 text-sm text-slate-500">This link has expired, was revoked, or was already used.</p><Link href="/" className="mt-6 inline-block text-sm font-semibold text-emerald-700">Go to SplitMate</Link></>}
  </section></main>;
}
