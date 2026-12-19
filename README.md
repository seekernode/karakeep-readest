# karakeep-readest

Read your [Karakeep](https://github.com/karakeep-app/karakeep) articles in
[Readest](https://github.com/readest/readest).

- Every unarchived Karakeep link with readable content shows up in a **Karakeep** folder
  in your Readest library, as an HTML book with its images embedded.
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
5. Optional: run `karakeep-readest serve` and add a Karakeep webhook (Settings >
   Webhooks) pointing at it, with the webhook secret as its token. Karakeep refuses to
   call private addresses unless the listener's hostname is in its
   `CRAWLER_ALLOWED_INTERNAL_HOSTNAMES`.

## License

AGPL-3.0. The book fingerprint is ported from Readest, which is AGPL-3.0.
