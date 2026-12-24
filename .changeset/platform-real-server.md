---
'@alore/platform-contract': minor
'@alore/platform-sdk': minor
---

additive: match the contract, fake server and SDK to what Alore serves. `GET /meta` lists features as an object of revisions, `POST /search` and the decision routes use the served shapes, and `decisions.registerTask` and `decisions.deleteTask` are new. A failed response keeps its HTTP status when its body is not problem+json.
