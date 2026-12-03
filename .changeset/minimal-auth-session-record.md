---
'@alore/auth-react-ui': minor
---

Persist a minimal session record instead of the XState snapshot

`localStorage.authState` used to hold `JSON.stringify(state)`. After a password login that snapshot kept the `VERIFY_LOGIN` event in `event`, `_event` and `history`, and with it the client-side Argon2 `passwordHash`, which the server accepts as the password. It outlived logout and token revocation.

The key now holds only `{ v: 2, rpDomain?, context: { sessionUser } }`, with the session user's identity fields and tokens. The `context.sessionUser` path is unchanged, so apps that read the tokens from it keep working. A signed-in state writes the record; explicit logout (`RESET` / `RESET_CONTEXT`) removes the key. Each `authService` instance reads current storage on creation instead of reusing an import-time cache.

Routine `<Auth>` mount and same-domain `authProviderConfigs` updates preserve an active signed-in session instead of sending `RESET`. Explicit `RESET` transitions (such as logout or returning to the login/register screen) remove the persisted session record.

The passkey rule is unchanged: a stored session is not restored when its `rpDomain` differs from the configured one (including when the stored one has none and the config has one), and the mismatched storage record is removed so direct storage readers agree with the inactive actor.

On load, an old snapshot that holds a session is rewritten as the minimal record (the user stays signed in) and one that does not, including a half-finished login, is deleted. Consumers that load signed-in routes before mounting the auth UI can also call the exported `migratePersistedAuthSession(localStorage)` helper eagerly on startup.
