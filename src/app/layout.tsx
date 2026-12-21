import type { Metadata } from "next";
import Link from "next/link";
import { LogOut } from "lucide-react";
import { auth, signOut } from "@/auth";
import "./globals.css";
export const metadata: Metadata = { title: "SplitMate — shared spending, made simple", description: "Track shared expenses and settle up with friends." };
export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await auth();
  async function logoutAction() {
    "use server";
    await signOut({ redirectTo: "/login" });
  }
  return <html lang="en"><body>
    {session?.user?.id && <header className="sticky top-0 z-20 flex items-center justify-between border-b border-[var(--line)] bg-white/95 px-5 py-2 backdrop-blur">
      <Link href="/" className="font-semibold text-emerald-800">SplitMate</Link>
      <form action={logoutAction}><button className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 hover:bg-emerald-50 hover:text-emerald-800"><LogOut size={16} />Log out</button></form>
    </header>}
    {children}
  </body></html>;
}
