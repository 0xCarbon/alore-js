---
'@alore/platform-contract': minor
'@alore/platform-sdk': minor
---

additive: `uploadFromBrowser` sends a file straight from a browser with a token for that one upload, which a backend gets from `uploads.createForBrowser` and renews with `uploads.issueToken`. Uploads retry through dropped connections, and a completion whose answer was lost is looked up, not repeated. Replaces `aloreBrowserClient`, `redeemUploadGrant` and `createGrant`, which no Alore server accepted.
