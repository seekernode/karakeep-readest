# Karakeep: what the bridge relies on

Verified against karakeep-app/karakeep `27bf814` (server version 0.36.0). Paths are
relative to that repo. REST base is `<KARAKEEP_URL>/api/v1`, auth is
`Authorization: Bearer <API key>`.

## Calls

| Call | Use |
|---|---|
| `GET /users/me` | `doctor`: the key is valid |
| `GET /bookmarks?archived=false&includeContent=true&limit=&cursor=` | the reading list; page with `nextCursor` until `null` |
| `GET /bookmarks/{id}?includeContent=true` | one bookmark with its article HTML |
| `GET /bookmarks/search?q=&includeContent=false&limit=100&cursor=` | the sync filter. `q` is the search-bar syntax (`#tag`, `list:Name`, `is:archived`, `or`, `-` to negate, parentheses; `packages/shared/searchQueryParser.ts:446`). `cursor` is a numeric offset, `nextCursor` the next one or `null` (`packages/api/routes/bookmarks.ts:65-100`). Qualifiers are matched in the database, then the hits come from Meilisearch (`packages/trpc/routers/bookmarks.ts:1029-1063`), so a bookmark not yet indexed is missing and search fails when Meilisearch is down |
| `PATCH /bookmarks/{id}` `{"archived": true\|false}` | archive (never `DELETE`) |
| `GET /bookmarks/{id}/highlights` | highlights on one bookmark (`rebuild` matches them to notes) |
| `POST /highlights` | create a highlight (body below) |
| `DELETE /highlights/{id}` | only for highlights the bridge created |
| `GET /lists` | every list: `id`, `name`, `parentId`, `type` (`manual`/`smart`; absent means manual) (`packages/shared/types/lists.ts:51`) |
| `GET /lists/{id}/bookmarks?includeContent=false&limit=100&cursor=` | a list's members, archived ones included; 100 is the page cap (`MAX_NUM_BOOKMARKS_PER_PAGE`, `packages/shared/types/bookmarks.ts:288`) |
| `POST /lists` `{"name", "icon", "type": "manual", "parentId"}` | two-way folders: make the list for a new Readest folder. `icon` is required (`packages/shared/types/lists.ts:25`) |
| `PUT /lists/{id}/bookmarks/{bookmarkId}` | add to a list; already in it is a no-op `204` (`packages/trpc/models/lists.ts:1268`) |
| `DELETE /lists/{id}/bookmarks/{bookmarkId}` | take out of a list; not in it answers `400` (`packages/trpc/models/lists.ts:1292`), which the bridge treats as done |
| `POST /bookmarks/{id}/tags` `{"tags": [{"tagName"}]}` | two-way tags: attach by name. Karakeep trims the name, strips leading `#`s, makes the tag when there is none of exactly that name (case counts), and records it as `human`; already attached is a no-op (`packages/trpc/routers/bookmarks.ts:1301`, `packages/shared/utils/tag.ts:6`) |
| `DELETE /bookmarks/{id}/tags` `{"tags": [{"tagId"}]}` | two-way tags: detach from this bookmark; the tag stays. The bridge never calls `DELETE /tags/{id}` |
| `GET /assets/{id}` | binary asset; fallback when article HTML is not inline. May answer 307 to a presigned URL, which is fetched **without** the API key |

Endpoint list: `packages/open-api/karakeep-openapi-spec.json` (`/bookmarks` :1017,
`/bookmarks/{bookmarkId}` :1491, `/bookmarks/{bookmarkId}/highlights` :2337,
`/highlights` :3618).

A bookmark (in the list and in one-bookmark responses) carries `tags`, each
`{id, name, attachedBy}` with `attachedBy` `ai` or `human`
(`packages/shared/types/tags.ts:18`, `packages/shared/types/bookmarks.ts:210`).

## Lists

- A membership row has an `addedAt` (`packages/db/schema.ts:601`), but no API returns it,
  so "the list a bookmark joined last" is only knowable by comparing passes.
- Nesting is `parentId`; a smart list can be a parent.
- The bridge never calls `DELETE /lists/{id}`; the client has no method for it.

## Article content

- `content.type == "link"` bookmarks carry `content.htmlContent`: a **body-only fragment**
  (`<div><p>…`), no `<title>`. Title is `content.title` (or the bookmark's own `title`
  when the user renamed it), author `content.author`.
- Long articles are also stored as an asset of type `linkHtmlContent`; with
  `includeContent=true` both the single and the list endpoint still returned the HTML
  inline in every case checked. If `htmlContent` is empty while a `linkHtmlContent` asset
  exists, fetch the asset. A link with neither (failed crawl) is skipped.
- `<img>` tags carry both `src` and `srcset`.
- `content.publisher` is the site name the crawler found (may be null).

## Preview image

- The crawler stores the page's preview image (og:image) as an asset of type
  `bannerImage`; `content.imageAssetId` names the same asset. The bookmark's `assets`
  list gives each asset's `id`, `assetType` and `size` in bytes.
- Fetched through `GET /assets/{id}` like any asset. Karakeep may re-encode it (WebP
  seen) and serves it with its real `Content-Type`.

## Highlight offsets

A highlight is `{bookmarkId, startOffset, endOffset, color, text, prefix, suffix, note}`
(`packages/shared/types/highlights.ts`). `color` is one of yellow, red, green, blue.

- Offsets are zero-based UTF-16 indexes, end exclusive, into the **concatenation of
  every text node** of `htmlContent` parsed into a container element
  (`packages/shared-react/components/BookmarkHtmlHighlighter.tsx:720` `getFullText`,
  `:740` `getTextOffset`). Whitespace-only text nodes between tags count.
- `prefix` / `suffix` are the 32 characters either side of the range
  (`packages/shared/utils/highlight-anchoring.ts:15`, `getHighlightContext`). Karakeep
  re-anchors highlights with them when offsets drift (`:150` `resolveHighlightRange`),
  so the bridge sends them too.
- Checked: parsing a real article with a DOM library and concatenating text nodes
  reproduced the stored `text` at the stored offsets for every one of 19 highlights.

## Webhooks

- Events: `created`, `edited`, `crawled`, `ai tagged`, `deleted`
  (`packages/shared/types/webhooks.ts:6`). Archiving goes through `updateBookmark`
  (`packages/trpc/routers/bookmarks.ts:580`), which fires `edited`. Attaching or detaching tags
  (`updateTags`) fires `edited` too (`packages/trpc/routers/bookmarks.ts:1495`); AI
  tagging fires `ai tagged` (`apps/workers/workers/inference/tagging.ts:724`).
- Delivery: `POST` JSON `{jobId, bookmarkId, userId, url, type, operation}`, with
  `Authorization: Bearer <token>` when the webhook has a token
  (`apps/workers/workers/webhookWorker.ts:142-146`).
- Karakeep refuses to call loopback, private, link-local and carrier-grade NAT
  addresses (`apps/workers/network.ts:16`) unless the target hostname is listed in
  `CRAWLER_ALLOWED_INTERNAL_HOSTNAMES` (`packages/shared/config.ts:344`).
- No REST endpoint manages webhooks, but the tRPC one accepts an API key:
  `POST <KARAKEEP_URL>/api/trpc/webhooks.create` with `Authorization: Bearer <API key>`
  and body `{"json": {"url", "events": [...], "token"}}`. `just e2e` sets its webhook up
  this way and proves archive fires `edited`.

## Test-only calls (`just e2e`)

- Sign-up: `POST <KARAKEEP_URL>/api/auth/sign-up/email` `{name, email, password}` with an
  `Origin` matching `NEXTAUTH_URL`; the first account is admin.
- API key: tRPC `apiKeys.exchange` `{keyName, email, password}`, no auth header.
- With no browser configured Karakeep logs "Running in browserless mode" and crawls with
  a plain HTTP fetch, which is enough for a static page.
