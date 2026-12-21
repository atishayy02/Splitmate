ALTER TABLE "expenses" ADD COLUMN "request_key" text;
UPDATE "expenses" SET "request_key" = "id" WHERE "request_key" IS NULL;
ALTER TABLE "expenses" ALTER COLUMN "request_key" SET NOT NULL;
CREATE UNIQUE INDEX "expenses_request_key_unique" ON "expenses" ("request_key");
ALTER TABLE "expense_shares" ADD COLUMN "value" text;
ALTER TABLE "group_members" ADD COLUMN "left_at" timestamp;

ALTER TABLE "invitations" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "invitations" ADD COLUMN "created_by" text;
UPDATE "invitations" i SET "created_by" = g."created_by" FROM "groups" g WHERE i."group_id" = g."id" AND i."created_by" IS NULL;
ALTER TABLE "invitations" ALTER COLUMN "created_by" SET NOT NULL;
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id");
ALTER TABLE "invitations" ADD COLUMN "revoked_at" timestamp;

ALTER TABLE "settlements" ADD COLUMN "request_key" text;
UPDATE "settlements" SET "request_key" = "id" WHERE "request_key" IS NULL;
ALTER TABLE "settlements" ALTER COLUMN "request_key" SET NOT NULL;
CREATE UNIQUE INDEX "settlements_request_key_unique" ON "settlements" ("request_key");
ALTER TABLE "settlements" ADD COLUMN "reversed_at" timestamp;
ALTER TABLE "settlements" ADD COLUMN "reversed_by" text;
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_reversed_by_users_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "users"("id");
ALTER TABLE "settlements" ADD COLUMN "reversal_note" text;

CREATE TABLE "expense_revisions" (
  "id" text PRIMARY KEY NOT NULL,
  "expense_id" text NOT NULL REFERENCES "expenses"("id"),
  "changed_by" text NOT NULL REFERENCES "users"("id"),
  "previous_version" jsonb NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX "expense_revisions_expense_idx" ON "expense_revisions" ("expense_id", "created_at");

ALTER TABLE "settlements" ADD COLUMN "created_by" text;
UPDATE "settlements" SET "created_by" = "payer_id" WHERE "created_by" IS NULL;
ALTER TABLE "settlements" ALTER COLUMN "created_by" SET NOT NULL;
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id");
