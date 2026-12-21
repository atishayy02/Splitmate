import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  select: vi.fn(),
  transaction: vi.fn(),
  insert: vi.fn(),
  values: vi.fn(),
  onConflictDoNothing: vi.fn(),
  returning: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/db", () => ({ db: { insert: mocks.insert, select: mocks.select, transaction: mocks.transaction } }));
vi.mock("@/db/schema", () => ({ users: { email: "users.email", id: "users.id" }, groupMembers: { userId: "groupMembers.userId", groupId: "groupMembers.groupId", leftAt: "groupMembers.leftAt" } }));
vi.mock("drizzle-orm", () => ({ and: vi.fn(), eq: vi.fn(), gt: vi.fn(), inArray: vi.fn(), isNull: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn((url: string) => { throw Object.assign(new Error("redirect"), { digest: `NEXT_REDIRECT;push;${url};307;` }); }) }));

import { createExpenseFormAction, signUpFormAction } from "./actions";

function signupForm(email = "person@example.com") {
  const form = new FormData();
  form.set("name", "Test Person");
  form.set("email", email);
  form.set("password", "test-password-123");
  return form;
}

describe("signup action safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insert.mockReturnValue({ values: mocks.values });
    mocks.values.mockReturnValue({ onConflictDoNothing: mocks.onConflictDoNothing });
    mocks.onConflictDoNothing.mockReturnValue({ returning: mocks.returning });
  });

  it("shows a safe duplicate-email message without raising a database exception", async () => {
    mocks.returning.mockResolvedValueOnce([{ id: "first-user" }]).mockResolvedValueOnce([]);

    let successRedirect = "";
    try { await signUpFormAction({ error: null }, signupForm(" Person@Example.com ")); }
    catch (error) { successRedirect = typeof error === "object" && error !== null && "digest" in error ? String(error.digest) : ""; }
    const state = await signUpFormAction({ error: null }, signupForm("person@example.com"));

    expect(successRedirect).toContain("/login?created=1");
    expect(state.error).toMatch(/already uses that email/i);
    expect(mocks.onConflictDoNothing).toHaveBeenCalledWith({ target: "users.email" });
    expect(mocks.values.mock.calls[0][0].email).toBe("person@example.com");
  });

  it("does not log SQL parameters or password hashes after an unexpected insert error", async () => {
    const sensitiveQuery = "Failed query params: person@example.com, SECRET_BCRYPT_HASH";
    mocks.returning.mockRejectedValue(Object.assign(new Error(sensitiveQuery), { cause: { code: "XX999" } }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const request = signUpFormAction({ error: null }, signupForm());

    await expect(request).rejects.toThrow("The request could not be completed.");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET_BCRYPT_HASH");
    expect(JSON.stringify(log.mock.calls)).not.toContain("person@example.com");
    expect(log.mock.calls[0]).toEqual(["SplitMate action failed", { code: "XX999" }]);
    log.mockRestore();
  });

  it("keeps a non-member expense request rejected without database writes", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "00000000-0000-4000-8000-000000000001" } });
    mocks.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) });
    const form = new FormData();
    form.set("groupId", "00000000-0000-4000-8000-000000000002");
    form.set("requestKey", "00000000-0000-4000-8000-000000000003");
    form.set("description", "Dinner");
    form.set("amount", "10.00");

    const state = await createExpenseFormAction({ error: null }, form);

    expect(state.error).toMatch(/not a member/i);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("returns validation feedback for an oversized expense before writes", async () => {
    const userId = "00000000-0000-4000-8000-000000000001";
    mocks.auth.mockResolvedValue({ user: { id: userId } });
    mocks.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ userId }]) }) });
    const form = new FormData();
    form.set("groupId", "00000000-0000-4000-8000-000000000002");
    form.set("requestKey", "00000000-0000-4000-8000-000000000003");
    form.set("description", "Dinner");
    form.set("amount", "21474836.48");
    form.set("payerIds", userId);
    form.set(`payerAmount_${userId}`, "21474836.48");
    form.set("participantIds", userId);

    const state = await createExpenseFormAction({ error: null }, form);

    expect(state.error).toMatch(/21,474,836\.47/);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});
