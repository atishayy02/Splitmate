ALTER TABLE "users" ADD COLUMN "session_version" integer NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD CONSTRAINT "users_session_version_check" CHECK ("session_version" >= 0);
