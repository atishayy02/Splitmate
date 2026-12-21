import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { compare } from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { logDatabaseError } from "@/db/safe-error";
import { users } from "@/db/schema";
import { z } from "zod";

export const { handlers, auth, signIn, signOut } = NextAuth({
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  providers: [Credentials({ credentials: { email: {}, password: {} }, async authorize(credentials) {
    const parsed = z.object({ email: z.string().email(), password: z.string().min(8) }).safeParse(credentials);
    if (!parsed.success) return null;
    let user: typeof users.$inferSelect | undefined;
    try {
      [user] = await db.select().from(users).where(eq(users.email, parsed.data.email.trim().toLowerCase())).limit(1);
    } catch (error) {
      logDatabaseError("SplitMate credential lookup failed", error);
      throw new Error("Authentication is temporarily unavailable.");
    }
    if (!user || !(await compare(parsed.data.password, user.passwordHash))) return null;
    return { id: user.id, name: user.name, email: user.email };
  } })],
  callbacks: {
    async jwt({ token, user }) {
      if (user?.id) token.sub = user.id;
      if (!token.sub) return token;

      try {
        const [account] = await db.select({ sessionVersion: users.sessionVersion }).from(users).where(eq(users.id, token.sub)).limit(1);
        const versionedToken = token as typeof token & { sessionVersion?: number };
        if (!account || (versionedToken.sessionVersion !== undefined && versionedToken.sessionVersion !== account.sessionVersion)) {
          delete token.sub;
          delete versionedToken.sessionVersion;
          return token;
        }
        // Tokens created before this migration are not trusted: a login must establish a current version.
        if (versionedToken.sessionVersion === undefined && !user?.id) {
          delete token.sub;
          return token;
        }
        versionedToken.sessionVersion = account.sessionVersion;
        return token;
      } catch (error) {
        logDatabaseError("SplitMate session validation failed", error);
        throw new Error("Authentication is temporarily unavailable.");
      }
    },
    session({ session, token }) {
      if (!session.user || !token.sub || typeof (token as typeof token & { sessionVersion?: number }).sessionVersion !== "number") {
        return { ...session, user: undefined };
      }
      session.user.id = token.sub;
      return session;
    },
  },
  events: {
    async signOut(message) {
      if (!("token" in message) || !message.token?.sub) return;
      try {
        // Atomic user-level versioning invalidates every extant JWT for this account.
        await db.update(users).set({ sessionVersion: sql`${users.sessionVersion} + 1` }).where(eq(users.id, message.token.sub));
      } catch (error) {
        logDatabaseError("SplitMate session revocation failed", error);
        throw new Error("Logout could not be completed. Please try again.");
      }
    },
  },
});
