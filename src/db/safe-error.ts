/** Return only a bounded PostgreSQL error code; Drizzle's message contains SQL and parameters. */
export function databaseErrorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth++) {
    if ("code" in current && typeof current.code === "string" && /^[A-Z0-9_]{1,32}$/.test(current.code)) return current.code;
    current = "cause" in current ? current.cause : undefined;
  }
  return "UNKNOWN";
}

export function logDatabaseError(context: string, error: unknown): void {
  console.error(context, { code: databaseErrorCode(error) });
}
