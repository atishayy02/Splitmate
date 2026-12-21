CREATE TABLE IF NOT EXISTS "users" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "password_hash" text NOT NULL,
  "image" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "groups" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "category" text NOT NULL DEFAULT 'Other',
  "currency" text NOT NULL DEFAULT 'INR',
  "created_by" text NOT NULL REFERENCES "users"("id"),
  "archived" boolean NOT NULL DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "group_members" (
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "role" text NOT NULL DEFAULT 'member',
  "joined_at" timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY ("group_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "group_members_user_idx" ON "group_members" ("user_id");
CREATE TABLE IF NOT EXISTS "invitations" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "email" text NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "expires_at" timestamp NOT NULL,
  "accepted_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "expenses" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "description" text NOT NULL,
  "amount" integer NOT NULL CHECK ("amount" > 0),
  "currency" text NOT NULL DEFAULT 'INR',
  "category" text NOT NULL DEFAULT 'Other',
  "paid_at" timestamp NOT NULL DEFAULT now(),
  "created_by" text NOT NULL REFERENCES "users"("id"),
  "deleted_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "expenses_group_date_idx" ON "expenses" ("group_id", "paid_at");
CREATE TABLE IF NOT EXISTS "expense_payers" (
  "expense_id" text NOT NULL REFERENCES "expenses"("id"),
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "amount" integer NOT NULL CHECK ("amount" >= 0),
  PRIMARY KEY ("expense_id", "user_id")
);
CREATE TABLE IF NOT EXISTS "expense_shares" (
  "expense_id" text NOT NULL REFERENCES "expenses"("id"),
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "amount" integer NOT NULL CHECK ("amount" >= 0),
  "method" text NOT NULL DEFAULT 'equal',
  PRIMARY KEY ("expense_id", "user_id")
);
CREATE TABLE IF NOT EXISTS "settlements" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text NOT NULL REFERENCES "groups"("id"),
  "payer_id" text NOT NULL REFERENCES "users"("id"),
  "recipient_id" text NOT NULL REFERENCES "users"("id"),
  "amount" integer NOT NULL CHECK ("amount" > 0),
  "method" text NOT NULL DEFAULT 'cash',
  "reference" text,
  "note" text,
  "settled_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "settlements_group_idx" ON "settlements" ("group_id");
CREATE TABLE IF NOT EXISTS "activity_events" (
  "id" text PRIMARY KEY NOT NULL,
  "group_id" text REFERENCES "groups"("id"),
  "actor_id" text REFERENCES "users"("id"),
  "type" text NOT NULL,
  "entity_id" text,
  "summary" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "activity_group_date_idx" ON "activity_events" ("group_id", "created_at");
