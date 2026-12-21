ALTER TABLE "groups" ADD COLUMN "accounting_mode" text NOT NULL DEFAULT 'legacy';
ALTER TABLE "groups" ADD COLUMN "ledger_epoch" integer NOT NULL DEFAULT 0;
ALTER TABLE "groups" ADD CONSTRAINT "groups_accounting_mode_check" CHECK ("accounting_mode" IN ('legacy', 'pairwise'));
ALTER TABLE "groups" ADD CONSTRAINT "groups_ledger_epoch_check" CHECK ("ledger_epoch" >= 0);

ALTER TABLE "expenses" ADD COLUMN "ledger_epoch" integer NOT NULL DEFAULT 0;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_ledger_epoch_check" CHECK ("ledger_epoch" >= 0);

ALTER TABLE "settlements" ADD COLUMN "status" text NOT NULL DEFAULT 'legacy';
ALTER TABLE "settlements" ADD COLUMN "ledger_epoch" integer NOT NULL DEFAULT 0;
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_status_check" CHECK ("status" IN ('legacy', 'pending', 'confirmed', 'disputed', 'cancelled', 'reversed'));
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_ledger_epoch_check" CHECK ("ledger_epoch" >= 0);

CREATE TABLE "group_accounting_cutovers" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL UNIQUE REFERENCES "groups"("id"),
  "ledger_epoch" integer NOT NULL,
  "accepted_by" text NOT NULL REFERENCES "users"("id"),
  "accepted_at" timestamp NOT NULL DEFAULT now(),
  "snapshot_hash" text NOT NULL,
  "accepted_balances" jsonb NOT NULL,
  "source_reference" jsonb NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "group_accounting_cutovers_epoch_check" CHECK ("ledger_epoch" > 0)
);
CREATE TABLE "opening_obligations" (
  "id" text PRIMARY KEY NOT NULL,
  "cutover_id" text NOT NULL REFERENCES "group_accounting_cutovers"("id"),
  "debtor_id" text NOT NULL REFERENCES "users"("id"),
  "creditor_id" text NOT NULL REFERENCES "users"("id"),
  "amount" integer NOT NULL,
  CONSTRAINT "opening_obligations_pair_check" CHECK ("debtor_id" <> "creditor_id" AND "amount" > 0),
  CONSTRAINT "opening_obligations_pair_unique" UNIQUE ("cutover_id", "debtor_id", "creditor_id")
);
CREATE INDEX "opening_obligations_cutover_idx" ON "opening_obligations" ("cutover_id");

CREATE TABLE "settlement_events" (
  "id" text PRIMARY KEY NOT NULL,
  "settlement_id" text NOT NULL REFERENCES "settlements"("id"),
  "actor_id" text NOT NULL REFERENCES "users"("id"),
  "from_status" text NOT NULL,
  "to_status" text NOT NULL,
  "note" text,
  "request_key" text NOT NULL UNIQUE,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "settlement_events_transition_status_check" CHECK ("from_status" IN ('legacy', 'pending', 'confirmed', 'disputed', 'cancelled', 'reversed') AND "to_status" IN ('legacy', 'pending', 'confirmed', 'disputed', 'cancelled', 'reversed'))
);
CREATE INDEX "settlement_events_history_idx" ON "settlement_events" ("settlement_id", "created_at");

CREATE TABLE "membership_episodes" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "role" text NOT NULL,
  "joined_at" timestamp NOT NULL,
  "left_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX "membership_episodes_group_user_idx" ON "membership_episodes" ("group_id", "user_id", "joined_at");
CREATE UNIQUE INDEX "membership_episodes_active_unique" ON "membership_episodes" ("group_id", "user_id") WHERE "left_at" IS NULL;
INSERT INTO "membership_episodes" ("id", "group_id", "user_id", "role", "joined_at", "left_at")
SELECT gen_random_uuid()::text, "group_id", "user_id", "role", "joined_at", "left_at" FROM "group_members";

CREATE TABLE "membership_events" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "actor_id" text NOT NULL REFERENCES "users"("id"),
  "event" text NOT NULL,
  "old_role" text,
  "new_role" text,
  "reason" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "membership_events_type_check" CHECK ("event" IN ('joined', 'left', 'removed', 'role_changed', 'rejoined'))
);
CREATE INDEX "membership_events_history_idx" ON "membership_events" ("group_id", "created_at");

CREATE FUNCTION "splitmate_immutable_row"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable SplitMate history rows cannot be changed';
END;
$$;
CREATE TRIGGER "group_accounting_cutovers_immutable" BEFORE UPDATE OR DELETE ON "group_accounting_cutovers" FOR EACH ROW EXECUTE FUNCTION "splitmate_immutable_row"();
CREATE TRIGGER "opening_obligations_immutable" BEFORE UPDATE OR DELETE ON "opening_obligations" FOR EACH ROW EXECUTE FUNCTION "splitmate_immutable_row"();
CREATE TRIGGER "settlement_events_immutable" BEFORE UPDATE OR DELETE ON "settlement_events" FOR EACH ROW EXECUTE FUNCTION "splitmate_immutable_row"();
CREATE TRIGGER "membership_events_immutable" BEFORE UPDATE OR DELETE ON "membership_events" FOR EACH ROW EXECUTE FUNCTION "splitmate_immutable_row"();
