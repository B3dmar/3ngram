---
"@3ngram/db": patch
"@3ngram/server": patch
---

A password reset now also revokes the live OAuth tokens the login authorized for other accounts and deletes the pending authorization codes it holds or minted (migration 0051, #567). A code minted before a reset can no longer be exchanged after it: the token exchange takes a shared lock on the account's and the actor's user rows and refuses when the code row is gone. Run the migration before deploying; it replaces `auth_reset_password` and adds no table or column.
