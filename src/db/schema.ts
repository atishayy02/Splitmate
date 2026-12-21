import { pgTable, text, timestamp, integer, boolean, index, primaryKey, jsonb, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const users = pgTable("users", {
  id: text("id").primaryKey(), name: text("name").notNull(), email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(), image: text("image"), sessionVersion: integer("session_version").notNull().default(0), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [check("users_session_version_check", sql`${t.sessionVersion} >= 0`)]);
export const groups = pgTable("groups", {
  id: text("id").primaryKey(), name: text("name").notNull(), description: text("description"), category: text("category").notNull().default("Other"),
  currency: text("currency").notNull().default("INR"), createdBy: text("created_by").notNull().references(() => users.id), archived: boolean("archived").notNull().default(false), accountingMode: text("accounting_mode").notNull().default("legacy"), ledgerEpoch: integer("ledger_epoch").notNull().default(0), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [check("groups_accounting_mode_check", sql`${t.accountingMode} in ('legacy', 'pairwise')`), check("groups_ledger_epoch_check", sql`${t.ledgerEpoch} >= 0`)]);
export const groupMembers = pgTable("group_members", {
  groupId: text("group_id").notNull().references(() => groups.id), userId: text("user_id").notNull().references(() => users.id), role: text("role").notNull().default("member"), joinedAt: timestamp("joined_at").notNull().defaultNow(), leftAt: timestamp("left_at"),
}, (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("group_members_user_idx").on(t.userId)]);
export const membershipEpisodes = pgTable("membership_episodes", {
  id: text("id").primaryKey(), groupId: text("group_id").notNull().references(() => groups.id), userId: text("user_id").notNull().references(() => users.id),
  role: text("role").notNull(), joinedAt: timestamp("joined_at").notNull(), leftAt: timestamp("left_at"), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("membership_episodes_group_user_idx").on(t.groupId, t.userId, t.joinedAt)]);
export const membershipEvents = pgTable("membership_events", {
  id: text("id").primaryKey(), groupId: text("group_id").notNull().references(() => groups.id), userId: text("user_id").notNull().references(() => users.id), actorId: text("actor_id").notNull().references(() => users.id),
  event: text("event").notNull(), oldRole: text("old_role"), newRole: text("new_role"), reason: text("reason"), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("membership_events_history_idx").on(t.groupId, t.createdAt)]);
export const invitations = pgTable("invitations", {
  id: text("id").primaryKey(), groupId: text("group_id").notNull().references(() => groups.id), createdBy: text("created_by").notNull().references(() => users.id), email: text("email"), tokenHash: text("token_hash").notNull().unique(), expiresAt: timestamp("expires_at").notNull(), acceptedAt: timestamp("accepted_at"), revokedAt: timestamp("revoked_at"), createdAt: timestamp("created_at").notNull().defaultNow(),
});
export const expenses = pgTable("expenses", {
  id: text("id").primaryKey(), requestKey: text("request_key").notNull().unique(), groupId: text("group_id").notNull().references(() => groups.id), description: text("description").notNull(), amount: integer("amount").notNull(), currency: text("currency").notNull().default("INR"), category: text("category").notNull().default("Other"), paidAt: timestamp("paid_at").notNull().defaultNow(), createdBy: text("created_by").notNull().references(() => users.id), deletedAt: timestamp("deleted_at"), ledgerEpoch: integer("ledger_epoch").notNull().default(0), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("expenses_group_date_idx").on(t.groupId, t.paidAt), check("expenses_amount_check", sql`${t.amount} > 0`), check("expenses_ledger_epoch_check", sql`${t.ledgerEpoch} >= 0`)]);
export const expensePayers = pgTable("expense_payers", {
  expenseId: text("expense_id").notNull().references(() => expenses.id), userId: text("user_id").notNull().references(() => users.id), amount: integer("amount").notNull(),
}, (t) => [primaryKey({ columns: [t.expenseId, t.userId] }), check("expense_payers_amount_check", sql`${t.amount} >= 0`)]);
export const expenseShares = pgTable("expense_shares", {
  expenseId: text("expense_id").notNull().references(() => expenses.id), userId: text("user_id").notNull().references(() => users.id), amount: integer("amount").notNull(), method: text("method").notNull().default("equal"), value: text("value"),
}, (t) => [primaryKey({ columns: [t.expenseId, t.userId] }), check("expense_shares_amount_check", sql`${t.amount} >= 0`)]);
export const settlements = pgTable("settlements", {
  id: text("id").primaryKey(), requestKey: text("request_key").notNull().unique(), groupId: text("group_id").notNull().references(() => groups.id), payerId: text("payer_id").notNull().references(() => users.id), recipientId: text("recipient_id").notNull().references(() => users.id), createdBy: text("created_by").notNull().references(() => users.id), amount: integer("amount").notNull(), method: text("method").notNull().default("cash"), reference: text("reference"), note: text("note"), settledAt: timestamp("settled_at").notNull().defaultNow(), reversedAt: timestamp("reversed_at"), reversedBy: text("reversed_by").references(() => users.id), reversalNote: text("reversal_note"), status: text("status").notNull().default("legacy"), ledgerEpoch: integer("ledger_epoch").notNull().default(0), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("settlements_group_idx").on(t.groupId), check("settlements_amount_check", sql`${t.amount} > 0`), check("settlements_status_check", sql`${t.status} in ('legacy', 'pending', 'confirmed', 'disputed', 'cancelled', 'reversed')`), check("settlements_ledger_epoch_check", sql`${t.ledgerEpoch} >= 0`)]);
export const groupAccountingCutovers = pgTable("group_accounting_cutovers", {
  id: text("id").primaryKey(), groupId: text("group_id").notNull().unique().references(() => groups.id), ledgerEpoch: integer("ledger_epoch").notNull(), acceptedBy: text("accepted_by").notNull().references(() => users.id), acceptedAt: timestamp("accepted_at").notNull().defaultNow(), snapshotHash: text("snapshot_hash").notNull(), acceptedBalances: jsonb("accepted_balances").notNull(), sourceReference: jsonb("source_reference").notNull(), createdAt: timestamp("created_at").notNull().defaultNow(),
});
export const openingObligations = pgTable("opening_obligations", {
  id: text("id").primaryKey(), cutoverId: text("cutover_id").notNull().references(() => groupAccountingCutovers.id), debtorId: text("debtor_id").notNull().references(() => users.id), creditorId: text("creditor_id").notNull().references(() => users.id), amount: integer("amount").notNull(),
}, (t) => [index("opening_obligations_cutover_idx").on(t.cutoverId), check("opening_obligations_pair_check", sql`${t.debtorId} <> ${t.creditorId} and ${t.amount} > 0`)]);
export const settlementEvents = pgTable("settlement_events", {
  id: text("id").primaryKey(), settlementId: text("settlement_id").notNull().references(() => settlements.id), actorId: text("actor_id").notNull().references(() => users.id), fromStatus: text("from_status").notNull(), toStatus: text("to_status").notNull(), note: text("note"), requestKey: text("request_key").notNull().unique(), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("settlement_events_history_idx").on(t.settlementId, t.createdAt)]);
export const expenseRevisions = pgTable("expense_revisions", {
  id: text("id").primaryKey(), expenseId: text("expense_id").notNull().references(() => expenses.id), changedBy: text("changed_by").notNull().references(() => users.id), previousVersion: jsonb("previous_version").notNull(), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("expense_revisions_expense_idx").on(t.expenseId, t.createdAt)]);
export const activityEvents = pgTable("activity_events", {
  id: text("id").primaryKey(), groupId: text("group_id").references(() => groups.id), actorId: text("actor_id").references(() => users.id), type: text("type").notNull(), entityId: text("entity_id"), summary: text("summary").notNull(), createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("activity_group_date_idx").on(t.groupId, t.createdAt)]);
