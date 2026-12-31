# Contributing

Thank you. Small, focused changes are the easiest to accept.

1. For anything bigger than a fix, open an issue first, so that nobody works for nothing.
2. `npm ci`, make your change, add a test, then run `npm run typecheck && npm test`.
3. Open a pull request that says what changes for the person using it.

How the code works:

- Every rule is enforced on the server. The web app only shows it.
- Messages from other people are untrusted. Show them as text, never as HTML, and never let them change settings.
- Read and write only rows of the signed-in account. A new route needs a test with a second account.
- Database changes are added at the end of `packages/worker/src/migrations.ts` and may run twice.
- No new dependency without a good reason.

This repository is exported from the one that also holds the cloud and Enterprise editions. An accepted change is applied there first and comes back with the next release, with you as co-author. By contributing you agree that your work is licensed under the Apache License 2.0, and may be used in all editions.

Please be kind to each other. Security problems: see [SECURITY.md](SECURITY.md), not an issue.
