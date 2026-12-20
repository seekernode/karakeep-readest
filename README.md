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
| `doctor` | check configuration, both servers, the state database, stored settings and the webhook secret |
| `settings [set <name> <value> \| unset <name>]` | show or change the feature switches (see Settings) |

## Settings

Every feature is a switch, and turning one off leaves the others working. Each has a
default, an env value (`KR_<NAME>`, e.g. `KR_COVERS=off`) that replaces it, and a value
stored in the state database that replaces both:

```
karakeep-readest settings                    # every switch, its value and where it comes from
karakeep-readest settings set covers off     # stored; the next sync follows it, no restart
karakeep-readest settings unset covers       # back to the env value or the default
```

| Setting | Default | Off means |
|---|---|---|
| `articles` | on | no new books, no re-uploads after a recrawl, nothing removed or brought back when you archive or unarchive in Karakeep. Books already on the shelf stay |
| `archive_on_finish` | on | finishing or deleting a book in Readest leaves the bookmark unarchived. A finished book stays on the shelf; a deleted one stays deleted |
| `highlights_to_karakeep` | on | highlights are not sent to Karakeep (and deleting one does not remove it there). Switching back on sends the ones made meanwhile |
| `covers` | on | new books get no cover. Switching back on gives every book its cover on later passes, without re-uploading the books |
| `webhook` | on | `serve` answers authorised webhook calls with `204` and does not sync; the timer still does |

`status` lists the switches that are off. A stored value that no longer parses is
ignored, with a line in `status` and `doctor`; a bad env value stops the command.

Not built: highlights from Karakeep into Readest. Placing a Karakeep highlight in the
book needs its position mapped to a Readest location, the reverse of `locate`. It would
be a `highlights_from_karakeep` switch beside `highlights_to_karakeep`, planning its own
actions from Karakeep's highlight list.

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
