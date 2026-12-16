# Which 3ngram server

Setup, brief and debrief read and write memory only through the 3ngram server signed in as the
account the API key belongs to. Run these steps before the first memory call, and stop where a
step says stop. The skill that sent you here gives the plugin's folder; `scripts/key-account`
below is in that folder.

1. Run `scripts/key-account`. It prints `key=value` lines and never the key. Never read the key
   file or the `THREENGRAM_API_KEY` variable yourself, and never ask for the key.
   - `account_id=<id>`: the key's account. Go on.
   - `error=no_hook`: stop. Say that `3ngram-hook` is not installed and that `/3ngram:setup`
     installs it.
   - `error=no_key`: stop. Say that no API key was found: the hook reads `THREENGRAM_API_KEY`,
     else the file the `key_file` line names.
   - Any other `error=<kind>`: stop, and quote the line.
2. Find every tool named `mcp__<server>__describe_environment`. The plugin's own server is
   `plugin_3ngram_3ngram`; you may also have another 3ngram server or connector. If the tools
   are deferred, load them first. Call each one once, with no arguments. Keep the answers that
   name an `account.id`. A server whose call fails, or whose answer names no `account.id`, is not
   signed in.
3. When exactly one server's `account.id` equals the key's account, use that server for every
   memory call that follows, and say once: `3ngram: account <id>, through <server>.` When more
   than one does, use the plugin's own server among them, or else the first.
4. When none does, stop before any memory call. Say `The API key belongs to account <key id>.`,
   then one line per server: `<server> is signed in as <id>.`, or `<server> is not signed in.`
   Then: `Sign in with /mcp as the key's account, or use that account's key.` When there is no
   such tool at all, say instead: `No 3ngram server is available. Run /mcp and sign in to
   3ngram.`
5. Never read from or write to a server whose account differs from the key's, even when it holds
   what was asked for.
