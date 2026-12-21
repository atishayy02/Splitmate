import Link from "next/link";
import { signIn } from "@/auth";

export default async function Login({ searchParams }: { searchParams: Promise<{ created?: string; error?: string; callbackUrl?: string }> }) {
  const query = await searchParams;
  const callbackUrl = query.callbackUrl?.startsWith("/") && !query.callbackUrl.startsWith("//") ? query.callbackUrl : "/";
  return <main className="grid min-h-screen place-items-center px-5 py-12"><section className="w-full max-w-md rounded-3xl border border-[var(--line)] bg-white p-8 shadow-sm">
    <Link href="/" className="flex items-center gap-3 text-xl font-bold"><span className="grid size-10 place-items-center rounded-xl bg-emerald-100 text-emerald-700">S</span>SplitMate</Link>
    <h1 className="mt-8 text-2xl font-bold">Welcome back</h1><p className="mt-2 text-sm text-slate-500">Sign in to see your groups and balances.</p>
    {query.created && <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">Account created. Sign in to continue.</p>}
    {query.error && <p className="mt-4 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">Sign in failed. Check your details and try again.</p>}
    <form className="mt-6 space-y-4" action={async (form) => { "use server"; await signIn("credentials", { email: form.get("email"), password: form.get("password"), redirectTo: callbackUrl }); }}>
      <label className="block text-sm font-medium">Email<input name="email" type="email" autoComplete="email" required className="mt-2 w-full rounded-xl border p-3" /></label>
      <label className="block text-sm font-medium">Password<input name="password" type="password" autoComplete="current-password" required className="mt-2 w-full rounded-xl border p-3" /></label>
      <button className="w-full rounded-xl bg-emerald-700 p-3 font-semibold text-white">Sign in</button>
    </form>
    <p className="mt-6 text-center text-sm text-slate-500">New to SplitMate? <Link className="font-semibold text-emerald-700" href={`/signup${callbackUrl === "/" ? "" : `?callbackUrl=${encodeURIComponent(callbackUrl)}`}`}>Create an account</Link></p>
  </section></main>;
}
