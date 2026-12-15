---
"@3ngram/db": minor
"@3ngram/schema": minor
---

Add the `account_grants` table (migration `0058`): which other accounts a login may authorize a connector for, with the display label the account picker shows. The engine stores these rows for a deployment's `resolveActAs` hook and never reads them to make a decision; self-host has no hook and writes no row.

The runtime role gets no privilege on the table. Four `SECURITY DEFINER` functions are the only way in: `auth_list_account_grants` (live accounts with a verified email, for the login or an unbound caller), `auth_grant_account` and `auth_withdraw_account` (unbound callers only), and `auth_drop_account_grants` (an erased user's rows). `@3ngram/schema` exports `MAX_ACCOUNT_GRANT_LABEL_LENGTH` (120) and `accountGrantLabelSchema`; the label CHECK is generated from that bound.

After migrating, run `provision-roles.sql` again: it grants the runtime role EXECUTE on the four functions.
