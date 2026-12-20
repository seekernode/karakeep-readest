# karakeep-readest

Read your [Karakeep](https://github.com/karakeep-app/karakeep) articles in
[Readest](https://github.com/readest/readest).

- Every unarchived Karakeep link with readable content shows up in a **Karakeep** folder
  in your Readest library, as an HTML book with its images embedded.
- Each book's cover is the article's preview image. An article without one gets a cover
  with its title and site name, coloured by site. Books added before covers existed get
  theirs on later passes, without being re-uploaded.
- Highlights (and their notes) you make in Readest are added to the Karakeep bookmark at
  the same spot.
- Marking a book Finished, or deleting it in Readest, archives the bookmark in Karakeep.
  Archiving in Karakeep removes the book from Readest; unarchiving brings it back.

It runs as a small CLI next to your servers: `sync` on a timer, and optionally `serve`
to receive Karakeep webhooks so new links appear within seconds.

Status: under construction.

## Setup

1. Copy `.env.example` to `.env` and fill it in: a Karakeep API key, the Readest sync
   server and account, and a random webhook secret.
2. `bun install && just build` produces `dist/karakeep-readest`.
3. `karakeep-readest doctor` checks both servers and your credentials.
4. Run `karakeep-readest sync` every few minutes (cron, systemd timer, any scheduler).
5. The first sync of a long reading list uploads `MAX_UPLOADS_PER_RUN` books per pass
   (25 by default), so the folder fills in over several passes. Covers count toward the
   same limit, after new books.
6. Optional: run `karakeep-readest serve` and add a Karakeep webhook (Settings >
   Webhooks) pointing at it, with the webhook secret as its token. Subscribe to
   `crawled` at least (plus `created`, `edited`, `deleted`): a new link has no text
   until it is crawled, so `created` alone finds nothing to upload. Karakeep refuses to
   call private addresses unless the listener's hostname is in its
   `CRAWLER_ALLOWED_INTERNAL_HOSTNAMES`.

## Commands

| Command | Does |
|---|---|
| `sync [--dry-run]` | one reconcile pass; `--dry-run` prints the plan and writes nothing |
| `serve` | webhook listener on `LISTEN_HOST:LISTEN_PORT`, `POST /webhook` with `Authorization: Bearer <WEBHOOK_SECRET>`; a valid call only makes a sync happen sooner |
| `status` | books on the shelf, highlights sent, highlights that could not be placed, items with errors, the last pass |
| `resync <bookmarkId\|--all>` | forget recorded failures so the next sync retries them |
| `rebuild [--dry-run]` | recreate the state database from both servers |
| `doctor` | check configuration, both servers, the state database and the webhook secret |

## End-to-end tests

`just e2e` starts a real Karakeep (pinned to the release the spec was checked against),
the bridge's webhook listener and a static site with synthetic articles in Docker, then
runs the whole cycle: save a link, see the book arrive through the webhook, highlight,
finish, delete, archive and unarchive. It needs Docker and a Readest sync server, which
you supply as a compose file named by `E2E_READEST_COMPOSE`. That file adds one service
called `readest` that:

- serves the Readest sync API (`/auth/v1`, `/api/sync`, `/api/storage`) on port 8080,
  published on `127.0.0.1` with a random host port (`"127.0.0.1::8080"`)
- accepts sign-ups at `/auth/v1/signup` and answers `/auth/v1/health`
- issues storage URLs under `http://readest:8080`, so the bridge container can reach them

`E2E_KEEP=1` leaves the stack running after the tests for debugging.

## License

AGPL-3.0. The book fingerprint is ported from Readest, which is AGPL-3.0. Title covers
are set in DejaVu Sans Bold, bundled unmodified under its own license
(`assets/fonts/LICENSE-DejaVu.txt`).
