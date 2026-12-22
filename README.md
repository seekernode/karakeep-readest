# karakeep-readest

Read your [Karakeep](https://github.com/karakeep-app/karakeep) articles in
[Readest](https://github.com/readest/readest).

- Every unarchived Karakeep link with readable content that matches your sync filter
  (by default, links tagged `article` or `to-readest`) shows up in a **Karakeep** folder
  in your Readest library, as an HTML book with its images embedded.
- Each book opens with the article's title and a link to the original page.
- Your manual Karakeep lists become folders inside it: a link in list "Tech" is in
  `Karakeep/Tech`, a nested list "Rust" under it in `Karakeep/Tech/Rust`, and a link in
  no list in `Karakeep` itself. Moving a link between lists, or renaming a list, moves
  the book, and moving a book between folders in Readest moves the link between lists;
  its highlights and reading progress stay.
- Each book carries the link's Karakeep tags, and a `list:<path>` tag for every list it
  is in (a book sits in one folder, but a link can be in several lists). Optionally, tags
  you add or remove in Readest change on the link too.
- Each book's cover is the article's preview image. An article without one gets a cover
  with its title and site name, coloured by site. Books added before covers existed get
  theirs on later passes, without being re-uploaded.
- Highlights (and their notes) you make in Readest are added to the Karakeep bookmark at
  the same spot.
- Archiving in Karakeep removes the book from Readest; unarchiving brings it back.
  Finishing or deleting a book in Readest leaves Karakeep alone unless you turn on
  `archive_on_finish`, which archives its bookmark.

It runs as a small CLI next to your servers: `sync` on a timer, and optionally `serve`
to receive Karakeep webhooks so new links appear within seconds, and to serve a small
control panel.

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
   `crawled` at least (plus `created`, `edited`, `ai tagged`, `deleted`): a new link has
   no text until it is crawled, so `created` alone finds nothing to upload. Attaching or
   removing a tag fires `edited`, and Karakeep's AI tagging fires `ai tagged`, which is
   what makes a link that just got its `article` tag show up within seconds. Karakeep refuses to
   call private addresses unless the listener's hostname is in its
   `CRAWLER_ALLOWED_INTERNAL_HOSTNAMES`.

When a new version changes how the book page is laid out, books you have not opened,
highlighted or bookmarked are rebuilt with it on the next passes. The rest keep the file
they have, because a new one would lose your place in it.

## Commands

| Command | Does |
|---|---|
| `sync [--dry-run] [--confirm-filter]` | one reconcile pass; `--dry-run` prints the plan and writes nothing; `--confirm-filter` applies a filter change that was held (see Sync filter) |
| `serve` | the control panel when `PANEL_PORT` is set (see Control panel), and the webhook listener on `LISTEN_HOST:LISTEN_PORT`, `POST /webhook` with `Authorization: Bearer <WEBHOOK_SECRET>`; a valid call only makes a sync happen sooner |
| `status` | books on the shelf, highlights sent, highlights that could not be placed, items with errors, the last pass |
| `resync <bookmarkId\|--all>` | forget recorded failures so the next sync retries them |
| `rebuild [--dry-run]` | recreate the state database from both servers |
| `doctor` | check configuration, both servers, the state database, stored settings and the webhook secret |
| `settings [set <name> <value> \| unset <name>]` | show or change the feature switches (see Settings) |
| `shelf [--dry-run]` | add a Readest shelf named after `READEST_GROUP` that shows that folder and every folder under it, just above the main library, so the articles are one tap away on every device. Run it once; it does nothing if a shelf of that name exists, never edits one, and a shelf you delete stays deleted until you run it again |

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
| `archive_on_finish` | off | finishing or deleting a book in Readest leaves the bookmark unarchived. A finished book stays on the shelf; a deleted one stays deleted. On: finishing or deleting a book archives its bookmark |
| `highlights_to_karakeep` | on | highlights are not sent to Karakeep (and deleting one does not remove it there). Switching back on sends the ones made meanwhile |
| `covers` | on | new books get no cover. Switching back on gives every book its cover on later passes, without re-uploading the books |
| `webhook` | on | `serve` answers authorised webhook calls with `204` and does not sync; the timer still does |
| `tags` | `one-way` | `off`: no tags are written, and books keep the ones they have. `one-way`: Karakeep's tags are copied onto the book. `two-way`: tags you add or remove in Readest also change on the link |
| `tags_human` | on | tags a person attached in Karakeep are not copied (and the ones the bridge copied are removed) |
| `tags_ai` | on | tags Karakeep's AI attached are not copied (and the ones the bridge copied are removed) |
| `tags_lists` | on | no `list:<path>` tags (and the ones the bridge wrote are removed). With `folders` off as well, the lists are not read at all |
| `sync_query` | `#article or #to-readest` | which unarchived links sync, in Karakeep's search syntax (`#tag`, `list:Name`, `or`, parentheses); `*` syncs every unarchived link. See Sync filter |
| `override_tag` | `to-readest` | a link with this tag always syncs, whatever `sync_query` and `exclude_domains` say |
| `exclude_domains` | `x.com,twitter.com,github.com,youtube.com,youtu.be` | links from these hosts (and their subdomains) never sync without the override tag; `none` for no hosts |
| `folders` | `two-way` | `off`: lists are not read, new books go to the `Karakeep` folder and no book is moved. `one-way`: Karakeep decides; a book you move to another folder inside `Karakeep` is put back. `two-way`: a book you move inside `Karakeep` stays where you put it, and its link moves to that folder's list |

### Folders

- Only manual lists are folders. Smart lists are saved searches, not places; a manual
  list nested under one still has the smart list's name in its folder path. A `/` in a
  list name becomes `-`, since Readest reads `/` as a nesting level.
- A book has one folder, so a link in several lists is filed by one rule: a list the
  link joined since the last sync wins (adding it to a list moves the book there);
  otherwise the book stays in the list it was filed under while the link is still in
  it; when it is not, or on the first sync, the first folder by path, A to Z.
- A book you move out of the `Karakeep` folder is yours: the bridge never moves it
  again, even after a recrawl. It moves it again only if you put it back inside.
- Two-way, a book you move to another folder inside `Karakeep` adds its link to that
  folder's list and takes it out of the one list the book was filed from; the link's
  other lists are left alone. A folder with no list yet (Readest makes a folder when you
  move a book into a new name) gets a new manual list, nested under the folder above it.
  Moving a book to `Karakeep` itself takes the link out of that list, and the book stays
  in `Karakeep` until the link joins another list. Renaming a folder in Readest moves
  its books into a new list; the old list stays, empty.
- The bridge never deletes a Karakeep list or bookmark. A folder whose list is a smart
  list cannot take books: the move fails, shows in `status`, and nothing changes.
- If both sides moved a book since the last sync, Karakeep wins: the book goes to the
  folder of its Karakeep list, and `status` shows the conflict for a week.
- Only the book's folder fields change on a move, never its file, fingerprint,
  highlights or reading progress. Books outside `Karakeep` are never touched.
- If the lists cannot be read, that sync moves nothing and new books go to `Karakeep`;
  they are filed on a later sync.
- Turning folders off leaves every book where it is.

### Tags

- A book's tags are the link's Karakeep tags plus `list:<path>` for each manual list it
  is in, the path being its folder below `Karakeep` (`list:Tech/Rust`). Readest's shelves
  can filter on them.
- Tags you add in Readest are yours: the bridge remembers which tags it wrote and only
  ever adds or removes those. In `one-way` a tag the bridge wrote and you removed comes
  back on the next sync; change it in Karakeep instead.
- In `two-way`, a tag you add to a book is attached to its link, and a mirrored tag you
  remove is detached from it. The tag itself is never deleted from Karakeep, and other
  links keep it. Turning `two-way` on also sends the tags you added in Readest before.
  Removing the tag your `sync_query` matches on (`article`, say) takes the book off the
  shelf, as it would in Karakeep.
- `list:` tags always come from Karakeep, even in `two-way`: one you remove returns, and
  one you type stays in Readest. Move the book between folders to change its list. With
  `tags_human` off, tags you add stay in Readest.
- Readest keeps a book's title, details and tags as one unit, and the newest edit wins. In
  `two-way`, a device that edits a book's details before it has synced the latest tags
  can therefore look like it removed them. That is why `one-way` is the default.
- A tag change never touches the book's file, fingerprint, highlights or progress; it
  syncs on Readest's metadata clock (`metadataUpdatedAt`), so the apps pick it up.
- If the lists cannot be read, that sync changes no tags, so list tags are never dropped
  by a failed read. Two-way folder moves update the list tags in the same sync.
- After `rebuild` the bridge no longer knows which tags it wrote, so the next sync only
  adds; a tag removed in Karakeep meanwhile stays on the book (and in `two-way` goes back
  onto the link).

### Sync filter

- A link syncs when it carries the override tag, or when it matches `sync_query` and its
  host is not excluded. The bridge runs the query through Karakeep's own search, always
  limited to unarchived links (`(<query>) -is:archived`), so any query that works in
  Karakeep's search bar works here.
- A link that leaves the filter (you remove its tag, or change the query) has its book
  removed from Readest. Nothing changes in Karakeep: it is not archived, and the
  highlights already sent stay. The bridge records that it removed the book, so this is
  never read as you deleting it.
- A link that matches again gets the same book back, with its highlights and reading
  progress.
- A pass that would remove more than half the books on the shelf is held: nothing is
  removed, `status` shows `HELD` with the counts, and `sync --confirm-filter` applies it.
  New matches still arrive while a removal is held. This catches a mistyped query.
- If Karakeep's search fails, that pass adds and removes nothing.
- Karakeep's search reads its search index, which it updates a few seconds after a link
  changes; a link missing from the index is treated as not matching until it is indexed.

`status` lists the switches that are off. A stored value that no longer parses is
ignored, with a line in `status` and `doctor`; a bad env value stops the command.

Not built: highlights from Karakeep into Readest. Placing a Karakeep highlight in the
book needs its position mapped to a Readest location, the reverse of `locate`. It would
be a `highlights_from_karakeep` switch beside `highlights_to_karakeep`, planning its own
actions from Karakeep's highlight list.

## Control panel

Set `PANEL_PORT` and `serve` also serves a web page, made for a phone, that:

- shows the shelf size, the last sync, articles with errors (with a Retry button each)
  and folder conflicts
- has a switch for every setting above; a change is stored like `settings set` and the
  next sync follows it, with no restart
- edits the sync filter, after a preview of how many links match and what would join and
  leave the shelf. A removal that is held shows with a button to confirm it
- starts a sync, or previews what the next one would do without changing anything

**The panel has no login.** Keep `PANEL_HOST` on loopback and put it behind a proxy that
admits only you. It answers only to loopback names and those in `PANEL_HOSTNAMES`,
refuses changes sent by other sites' pages, and never sends API keys, passwords or the
webhook secret to the browser. The proxy must pass the browser's `Host` header through.
It listens on its own port, so whoever can reach the webhook cannot reach the panel.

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

The panel test drives a headless browser through the
[agent-browser](https://github.com/vercel-labs/agent-browser) CLI, which must be on
`PATH`. Set `AGENT_BROWSER_EXECUTABLE_PATH` to use an installed Chrome.

`E2E_KEEP=1` leaves the stack running after the tests for debugging.

## License

AGPL-3.0. The book fingerprint is ported from Readest, which is AGPL-3.0. Title covers
are set in DejaVu Sans Bold, bundled unmodified under its own license
(`assets/fonts/LICENSE-DejaVu.txt`).
