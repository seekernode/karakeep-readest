# Readest: what the bridge relies on

Verified against readest/readest `v0.12.26` (`cefdc9edd`). App paths are relative to
`apps/readest-app/src/`. `<API>` is `<READEST_URL>/api`.

## Auth

GoTrue password grant: `POST <auth base>/auth/v1/token?grant_type=password` with
`{"email","password"}` returns `access_token` (1 h), `refresh_token`. Every API call sends
`Authorization: Bearer <access_token>`. An expired token gets **403**
`{"error":"Not authenticated"}` from `/api/sync`, not 401. Hosted Supabase also needs an
`apikey: <anon key>` header on auth calls.

## Book fingerprint

`hash` = partial MD5 over 1 KiB windows (`utils/md5.ts:12` `partialMD5Ranges`, `:26`
`partialMD5`). Ported verbatim in `src/fingerprint.ts`; the unit test pins it to values
produced by upstream's own function.

## Uploading a book

1. `POST <API>/storage/upload` `{fileName: "Readest/Books/<hash>/<hash>.html", fileSize,
   bookHash: <hash>}` returns `{uploadUrl, fileKey}`. `fileSize` must be non-zero.
2. `PUT uploadUrl` with the bytes and `Content-Length`; any 2xx is success.
3. Push the book row (below) with `uploadedAt` set.

The native apps name their own uploads `<safe title>.<ext>`; the server's download
fallback accepts the `<hash>.<ext>` key the bridge uses.

## Covers

- Key `Readest/Books/<hash>/cover.png` (`utils/book.ts:64`), uploaded like a book file
  with `bookHash`. Re-uploading the same key with a new size replaces it.
- The name is fixed, the format is not: the apps decode covers by their header
  (`app/reader/hooks/useAutoSaveBookCover.ts:53`), and readest-app itself writes
  Audiobookshelf's JPEGs there (`services/audiobookshelf/librarySync.ts:221`). The bridge
  stores JPEG, PNG, WebP or GIF bytes as they are and refuses anything else (SVG
  included).
- When an app downloads it (`app/library/hooks/useBooksSync.ts:250,320,379`,
  `services/cloudService.ts:295` `downloadBookCovers`): a book new to that device always
  gets its cover fetched. A book the device already holds is re-fetched only by
  `needsCoverRefresh` (`app/library/utils/libraryUtils.ts:1302`): never fetched before
  (`coverDownloadedAt` null), or the synced `coverHash` differs **and** the synced
  `coverUpdatedAt` is newer. Opening a book stamps `coverDownloadedAt` even without a
  cover (`hooks/useMakeBookAvailable.ts:57`), so a cover added later must come with a
  new `coverHash` and `coverUpdatedAt`, or devices that opened the book never see it.
- `coverHash` is `partialMD5` of the cover bytes (`services/bookService.ts:367`).

## `/api/sync`

- Pull: `GET <API>/sync?since=<ms>&type=<books|notes|configs|>&book=<hash|>&meta_hash=`
  returns `{books, notes, configs, ...}` as DB rows (snake_case).
- Push: `POST <API>/sync` `{books: [], notes: [], configs: []}` with camelCase records
  (`utils/transform.ts:79` books, `:206` notes). The server stamps `updated_at` itself.
- **A pushed record overwrites the whole row:** the server writes NULL into every column
  the record leaves out (reading progress, tags, cover). The bridge changes a book by
  re-pushing the pulled record whole, with `updatedAt` newer than the server's.
- Reading status merges on its own stamp: a pushed `readingStatus` wins only if its
  `readingStatusUpdatedAt` is at least the server's, so a resurrect sets both.
- Pulled timestamps are ISO strings; pushed ones are ms. `metadata` is pulled as a JSON
  string and pushed as an object.

Book record the bridge pushes:

| Field | Value |
|---|---|
| `hash`, `format` | fingerprint, `"HTML"` (`libs/document.ts:177`) |
| `title`, `sourceTitle`, `author` | article title, title, author or `""` |
| `groupName`, `groupId`, `groupUpdatedAt` | folder name, `md5(groupName).slice(0,7)` (`app/library/utils/libraryUtils.ts:190-199`), now |
| `metadata`, `metadataUpdatedAt` | object; stored as a JSON string. Carries `karakeepId` |
| `readingStatus` | `unread` on upload; the app sets `reading`/`finished` |
| `createdAt`, `updatedAt`, `uploadedAt` | ms |
| `deletedAt` | ms to tombstone; `null` with a newer `updatedAt` resurrects |
| `coverHash`, `coverUpdatedAt` | `partialMD5` of the uploaded cover, now (see Covers) |
| `tags` | string array: the reader's tags plus the bridge's; a tag change also stamps `metadataUpdatedAt` |

- `tags` belongs to the metadata group with `title`, `author` and `metadata`, which the
  apps merge on its own `metadataUpdatedAt` clock rather than the row's `updatedAt`
  (`types/book.ts:185`, `app/library/hooks/useBooksSync.ts:276-286`). The library
  compares tags trimmed (`app/library/utils/libraryUtils.ts:271`).
- Removing a book's last tag in the app writes `tags: []` (`applyBookTagEdits`,
  `app/library/utils/libraryUtils.ts:303`); a record that never had the field is stored as
  `null`. The bridge reads only the first as the reader removing tags.

Checked: after the web app opened the book, moved through it and pushed progress, the
row's `metadata.karakeepId` was intact. `refreshBookMetadata` (`services/bookService.ts:1339`)
and a re-import do replace `metadata`, so the state DB, not `metadata`, is the source of
truth for the bookmark link.

### Nested folders

- A nested folder is one `groupName` holding the whole path joined by `/`, e.g.
  `Karakeep/Tech/Rust`. `groupId` is `md5Fingerprint` of that full path
  (`utils/md5.ts:7`), not of the last segment.
- Folders are not records of their own: the app derives every folder and each of its
  parents from the books' `groupName`s (`store/libraryStore.ts:240-256`). An empty folder
  never reaches the server, so a folder made in Readest is only visible to the bridge
  once a book is moved into it.
- Renaming a folder in the app rewrites the `groupName` of every book in it and below it
  (`app/library/components/GroupingModal.tsx:186-193`); a new folder made inside another
  is prefixed with the parent path (`GroupingModal.tsx:213-214`). The parent path is
  everything before the last `/` (`libraryStore.ts:296-300`), so a `/` inside one
  segment's name would read as a nesting level.

## Rendering HTML books

`utils/html.ts:38` `makeHtmlBook`: DOMParser, then Readability (`:60`), then
`sanitizeHtml`. Title comes from Readability or `<title>`; author is always `''` (`:74`).
The sanitizer forbids `script, style, iframe, object, embed, form, input` and the
`srcset` attribute (`utils/sanitize.ts:137-138`): video embeds vanish silently, `<img src>`
survives, `data:` URIs pass.

Readability (0.6.0) shapes what the bridge can add to the page:

- It removes the first `h1`/`h2` that repeats the page's `<title>` (`Readability.js:1105`,
  `:2677`), so the article title is an `h3`.
- It keeps the best-scoring container and drops neighbours that are mostly links
  (`Readability.js:1431-1480`), so the title and source link go inside the element that
  holds most of the text.
- A tapped link in the reader asks first, then opens the system browser
  (`app/reader/components/ExternalLinkConfirm.tsx`).

## Notes (highlights)

A highlight made in the app arrives on pull as a `notes` row:

| Field | Example |
|---|---|
| `id` | short random id |
| `book_hash`, `meta_hash` | the book |
| `type`, `style`, `color` | `annotation`, `highlight`, `yellow` |
| `text` | the selected text, as rendered (after Readability) |
| `note` | the user's note, `""` if none |
| `cfi` | `epubcfi(/6/2!/4/8,/1:0,/1:56)` |
| `xpointer0`, `xpointer1` | `/body/DocFragment[1]/body/p[4]/text().0` |
| `deleted_at` | set when the user removes it |

The bridge locates `text` in Karakeep's text and uses the paragraph index in
`xpointer0` only to break ties between repeated quotes.
