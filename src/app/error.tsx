"use client";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main className="grid min-h-screen place-items-center px-5 py-12">
    <section className="w-full max-w-md rounded-3xl border border-[var(--line)] bg-white p-8 text-center shadow-sm">
      <p className="text-sm font-semibold uppercase tracking-wide text-emerald-700">SplitMate</p>
      <h1 className="mt-4 text-2xl font-bold">We couldn’t complete that request</h1>
      <p className="mt-2 text-sm text-slate-500">Your data is safe. Please try again.</p>
      <button onClick={reset} className="mt-6 rounded-xl bg-emerald-700 px-5 py-3 font-semibold text-white">Try again</button>
    </section>
  </main>;
}
