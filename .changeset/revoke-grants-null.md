---
"@3ngram/db": patch
---

Migration 0056 re-creates `auth_revoke_login_grants` (0054) so it refuses a NULL login outright (#591). An unbound caller passing NULL slipped past its tenant guard and then matched no rows, so nothing was ever revoked by mistake; now it raises `null_value_not_allowed`. The rest of the function is unchanged, and `CREATE OR REPLACE` keeps its owner and grants, so `provision-roles.sql` needs no rerun for this migration. New drift tests pin `SET search_path` on the latest definition of every `SECURITY DEFINER` function and keep the function's token and code lock passes identical to the password reset's.
