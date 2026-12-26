-- issue #529: when set, the account's own email and password are refused
-- (password sign-in, a reset request, the OAuth consent credential step).
-- Nullable with no default, so this is a catalog-only change: no table
-- rewrite, no backfill, and NULL (sign-in allowed) on every existing row.
ALTER TABLE "users" ADD COLUMN "login_disabled_at" timestamp with time zone;