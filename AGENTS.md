# karakeep-readest: working rules

A bridge that keeps a Readest library in step with a Karakeep reading list:
unarchived Karakeep articles become HTML books in a Readest folder, Readest
highlights become Karakeep highlights, and (when switched on) finishing a book archives it.

## Rules

- **Never delete anything in Karakeep.** The bridge only archives (reversible) and
  creates highlights. The only removals: a highlight the bridge itself created, a
  bookmark's place in the list it was filed from, and a mirrored tag the reader took off
  the book (detached from that bookmark, never deleted).
- **Reconcile, never replay events.** `sync` reads the current state of both sides and
  fixes the differences; running it twice changes nothing the second time. Webhooks only
  make a run happen sooner.
- **Never guess a highlight's position.** If the quote can't be located uniquely, record
  a failure that `status` shows and move on.
- **Nothing private in this repo, ever** — public repo. No hostnames, domains, IPs,
  usernames, emails, home paths, secret names, real article titles/ids or screenshots of
  real data, in code, docs, tests or commit messages. URLs and credentials come from env
  (see `.env.example`). Test data is synthetic. Real-data checks are local scripts kept
  outside the repo. `just leak-scan` enforces this; set `LEAK_BLOCKLIST` to a private
  word list to cover deployment-specific names.
- **Logs redact tokens**, including the `token=` query on Karakeep asset URLs.
- Every outside service (Karakeep, Readest, HTTP fetch, clock, state DB) sits behind an
  interface so unit tests run on fakes with no network.

## Gate

`just gate` (lint, typecheck, unit tests, leak scan) must pass before every push; CI runs
the same. `just e2e` starts real Karakeep and Readest servers and runs the full cycle
locally; it is not run in CI.

## Where the contracts live

- `docs/spec/karakeep.md` — every Karakeep call and behaviour the bridge relies on.
- `docs/spec/readest.md` — the Readest auth, storage and sync calls, book and note shapes.

Each fact cites the upstream source `file:line` at the pinned commit. Re-verify against
upstream before changing code that depends on one.

## Commits

`<scope>: <imperative change>`, 60 characters max; the why goes in the body.
