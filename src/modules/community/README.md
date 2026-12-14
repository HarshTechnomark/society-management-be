# Module 26: Community (backend)

Spec: `Society_Management_Build_Modules/Markdown_for_AI/26_Community.md`. This file is the contract the three build parts
(A, B, C) and the FE work from. Where the spec is loose, the decision is written here (section 8) and wins.

Contents: 1 shared building blocks · 2 endpoint contract · 3 RESPONSE CONTRACT · 4 error codes · 5 notifications and deep
links · 6 realtime, audit, jobs · 7 parts plan · 8 decisions and deviations · 9 notes for the parts.

## 1. Shared building blocks (prep, done)

| File                                          | What it gives                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `community.constants.ts`                      | `PERM`, `ENT`, every enum of section 7, `SETTING` keys, `LIMITS`, `RATE_BUCKETS`, `ERR` + `ERR_STATUS`, `ENTITY` / `AUDIT_TYPE` / `auditAction`, `JOBS`, `COMMUNITY_QUEUE`, `FILE_PURPOSE`, `TEMPLATES` (all section 10 keys), `TEXT`                                                                                                                                                                              |
| `community.errors.ts`                         | builders for every section 12 code: `communityError(code)`, `notFound`, `invalidState`, `staleVersion`, `duplicate`, `noUnit`, `roleNotAllowed`, `postingRestricted(endsAt)` (`errors[0].endsAt`), `userBlocked`, `selfModeration`, `selfAction`, `groupNotMember`, `contentBlocked`, `prohibitedItem`, `fileNotLinkable`, `rateLimited(seconds, bucket)` (`Retry-After` + `errors[0].retryAfterSeconds`)          |
| `community.text.ts`, `community.profanity.ts` | BR-26-11..13: `filterText(text, { blockedWords, maskPhoneNumbers, field })` → `{ text, flags, societyWordHit }` (throws 422 on platform words or > 3 links); `mergeFilters`; `assertNotProhibited` (BR-26-43); `textFingerprint`                                                                                                                                                                                   |
| `community.settings.ts`                       | `communitySettings(societyId)` → typed `CommunitySettings` (keys without the `community.` prefix)                                                                                                                                                                                                                                                                                                                  |
| `community.access.ts`                         | `has`, `isModerator`, `societyIdOf`, `userIdOf`, `strongestRelation`, `defaultUnitId` (BR-26-2), `pickUnit`, `roleAllowed` (BR-26-3), `activeBan` / `assertNotBanned` (BR-26-27), `assertWriter(ctx, { settings, unitId, start, banExempt, t })` → `{ unitId }`, `isBlocked`, `assertNotBlockedBy` (BR-26-7), `assertNoBlockEitherWay`, `assertNotSelfModeration` (BR-26-23), `assertVersion`, `assertSameSociety` |
| `community.approval.ts`                       | `decideStatus(ctx, { target, settings, societyWordHit, category, t })` (BR-26-14, 18, 49), `decideEditStatus` (BR-26-15), `publishedPostCount`                                                                                                                                                                                                                                                                     |
| `community.ratelimit.ts`                      | `consumeRate(ctx, bucket, settings)` (BR-26-19; call LAST inside the write transaction), `duplicateWindowStart()`, `assertNotDuplicate(text, recentTexts)` (BR-26-20), `resetCommunityRateLimits`                                                                                                                                                                                                                  |
| `community.visibility.ts`                     | THE scope: `visibleTo(ctx, kind, { mode, own, statuses, alias })` and `visibleToSql` for `post`, `comment`, `listing`, `lostFound`, `event`, `group`, `groupMember` (section 5; see its header)                                                                                                                                                                                                                    |
| `community.authors.ts`                        | `authorResolver(ctx, settings).load(refs)` → `book.get(userId, unitId)`: `AuthorDto` (BR-26-58, 59, 61); `shortName`                                                                                                                                                                                                                                                                                               |
| `community.audit.ts`                          | `communityAudit(ctx, { action, entityType, entityId, before, after, reason, system }, t)`; text fields become `<field>Length` (13.2)                                                                                                                                                                                                                                                                               |
| `community.realtime.ts`                       | `ROOM.community/group/admin/user`, `RT` event names, `emitAfterCommit(t, room, event, payload)`, `canJoinCommunityRoom` (9.4)                                                                                                                                                                                                                                                                                      |
| `community.notify.ts`                         | `notifyAfterCommit(t, { templateKey, recipients, data, societyId, dedupeKey })`, `communityNotifyCalls` (every call recorded for tests), `toPermission`, `toUsers`                                                                                                                                                                                                                                                 |
| `community.ports.ts`                          | `communityPorts().files`: `link`, `replace`, `unlink`, `list`, `downloadUrl`, `deleteForRetention`; `photoDtos(fileIds)`; `setCommunityPorts`, `resetCommunityPorts`                                                                                                                                                                                                                                               |
| `community.validation.ts`                     | Zod pieces: `id`, `idParam`, `emptyQuery`, `emptyBody`, `qInt`, `qBool`, `pageQuery`, `cursorQuery(max)`, `searchText`, `version`, `note`, `photoIds(max, min)`                                                                                                                                                                                                                                                    |
| `community.paging.ts`                         | `page(items, page, limit, total)`, `cursorPage(items, nextCursor)`, `encodeCursor`, `decodeCursor`                                                                                                                                                                                                                                                                                                                 |
| `community.http.ts`                           | route blocks: `society()`, `can(...)`, `feature(key, 'read'?)`, `featureWhen(key, pred)`, `idem()`, `noSupport()`, `h(fn)`, `v(req)`                                                                                                                                                                                                                                                                               |
| `community.config.*`                          | `GET /community/config` (8.2), done and tested                                                                                                                                                                                                                                                                                                                                                                     |
| `community.routes.ts`                         | index: mounts `community.config.routes.ts`, `community.feed.routes.ts` (A), `community.events.routes.ts` (B), `community.boards.routes.ts` (C)                                                                                                                                                                                                                                                                     |
| `community.register.ts`                       | `registerCommunity()` (server and worker) calls `registerCommunityFeed/Events/Boards` from the three wire files                                                                                                                                                                                                                                                                                                    |

Models: `Group`, `CommunityEvent` (table `events`), `Post`, `PostComment`, `PostReaction`, `PostReport`, `EventRsvp`,
`MarketplaceListing`, `GroupMember`, `LostFoundItem` (associations in `src/models/index.ts`, "module 26" block).
Tests reset: the ten tables are in `resetAll` (`tests/helpers/auth.ts`), which also calls `resetCommunityPorts()` and
clears `communityNotifyCalls`. Fixtures: `residentWorld()` (`tests/helpers/resident.ts`), `memberOf`, `featureOff`,
`setSetting`, `memberCtx(societyId, userId)` for service-level tests.

## 2. Endpoint contract (8.1)

Every route: `society()` → `can(...)` → `feature(key)` (`'read'` on every GET) → `validate({ params, query, body })` with
`.strict()` schemas → `featureWhen(...)` when a plan key depends on the body → `idem()` where marked → handler. No route
allows suspended societies (2.3). "Route `can`" is the middleware list; "service" is the ownership or role check the
service does after it (403 `PERMISSION_DENIED` unless stated). Base path `/api/v1`.

Entitlement short names: FEED `community.community_feed`, MOD `community.moderation_and_safety_layer`, EVT
`community.events_with_rsvp`, TICKET `community.event_ticketing_and_contributions`, FEST
`community.festival_event_with_contributions`, GAL `community.photo_gallery`, MKT `community.marketplace_and_classifieds`,
RELAY `community.contact_privacy_relay`, GRP `community.interest_groups_and_clubs`, LF `community.lost_and_found`.
Permission short names: `rc.view` / `rc.create` = `resident.community.view` / `.create`; `p.view/edit/delete/approve`
= `community.posts.*`; `e.view/create/edit/delete` = `community.events.*`.

| #   | Method | Path                                              | Route `can`                   | Service check                                          | Ent.                                   | Idem | Part |
| --- | ------ | ------------------------------------------------- | ----------------------------- | ------------------------------------------------------ | -------------------------------------- | ---- | ---- |
| 1   | GET    | `/community/config`                               | rc.view, p.view               |                                                        | FEED                                   |      | prep |
| 2   | GET    | `/community/posts`                                | rc.view, p.view               | `status` only with p.view                              | FEED                                   |      | A    |
| 3   | POST   | `/community/posts`                                | rc.create                     | writer                                                 | FEED                                   | yes  | A    |
| 4   | GET    | `/community/posts/:id`                            | rc.view, p.view               |                                                        | FEED                                   |      | A    |
| 5   | PATCH  | `/community/posts/:id`                            | rc.create                     | author                                                 | FEED                                   |      | A    |
| 6   | DELETE | `/community/posts/:id`                            | rc.create                     | author                                                 | FEED                                   |      | A    |
| 7   | GET    | `/community/posts/:id/comments`                   | rc.view, p.view               |                                                        | FEED                                   |      | A    |
| 8   | POST   | `/community/posts/:id/comments`                   | rc.create                     | writer                                                 | FEED                                   | yes  | A    |
| 9   | DELETE | `/community/comments/:id`                         | rc.create                     | author                                                 | FEED                                   |      | A    |
| 10  | PUT    | `/community/posts/:id/reaction`                   | rc.create                     | writer                                                 | FEED                                   |      | A    |
| 11  | DELETE | `/community/posts/:id/reaction`                   | rc.create                     |                                                        | FEED                                   |      | A    |
| 12  | PUT    | `/community/comments/:id/reaction`                | rc.create                     | writer                                                 | FEED                                   |      | A    |
| 13  | DELETE | `/community/comments/:id/reaction`                | rc.create                     |                                                        | FEED                                   |      | A    |
| 14  | POST   | `/community/reports`                              | rc.view                       |                                                        | MOD                                    | yes  | A    |
| 15  | GET    | `/community/blocks`                               | rc.view                       |                                                        | MOD                                    |      | A    |
| 16  | PUT    | `/community/blocks/:userId`                       | rc.view                       |                                                        | MOD                                    |      | A    |
| 17  | DELETE | `/community/blocks/:userId`                       | rc.view                       |                                                        | MOD                                    |      | A    |
| 18  | GET    | `/community/moderation/reports`                   | p.view (+ `noSupport()`)      |                                                        | MOD                                    |      | A    |
| 19  | GET    | `/community/moderation/pending`                   | p.view                        |                                                        | MOD                                    |      | A    |
| 20  | POST   | `/community/moderation/:targetType/:id/hide`      | p.edit                        | BR-26-23                                               | MOD                                    |      | A    |
| 21  | POST   | `/community/moderation/:targetType/:id/restore`   | p.edit                        | BR-26-23                                               | MOD                                    |      | A    |
| 22  | POST   | `/community/moderation/:targetType/:id/remove`    | p.delete                      | BR-26-23                                               | MOD                                    |      | A    |
| 23  | POST   | `/community/moderation/:targetType/:id/approve`   | p.approve                     | BR-26-23                                               | MOD                                    |      | A    |
| 24  | POST   | `/community/moderation/:targetType/:id/reject`    | p.approve                     | BR-26-23                                               | MOD                                    |      | A    |
| 25  | POST   | `/community/moderation/posts/:id/pin`             | p.edit                        |                                                        | FEED                                   |      | A    |
| 26  | POST   | `/community/moderation/posts/:id/unpin`           | p.edit                        |                                                        | FEED                                   |      | A    |
| 27  | POST   | `/community/moderation/posts/:id/lock-comments`   | p.edit                        |                                                        | MOD                                    |      | A    |
| 28  | POST   | `/community/moderation/posts/:id/unlock-comments` | p.edit                        |                                                        | MOD                                    |      | A    |
| 29  | POST   | `/community/moderation/reports/dismiss`           | p.edit                        |                                                        | MOD                                    |      | A    |
| 30  | GET    | `/community/moderation/sanctions`                 | p.view                        |                                                        | MOD                                    |      | A    |
| 31  | POST   | `/community/moderation/sanctions`                 | p.edit, p.approve             | WARNING p.edit, POSTING_BAN p.approve                  | MOD                                    | yes  | A    |
| 32  | POST   | `/community/moderation/sanctions/:id/lift`        | p.edit, p.approve             | by the row's type                                      | MOD                                    |      | A    |
| 33  | GET    | `/community/moderation/users/:userId`             | p.view                        |                                                        | MOD                                    |      | A    |
| 34  | GET    | `/community/events`                               | rc.view, e.view               | `view=ALL`/`status` only with e.view                   | EVT                                    |      | B    |
| 35  | POST   | `/community/events`                               | e.create, rc.create           | residents: mode + BR-26-3 + writer; fee modes e.create | EVT (+TICKET / FEST via `featureWhen`) | yes  | B    |
| 36  | GET    | `/community/events/:id`                           | rc.view, e.view               |                                                        | EVT                                    |      | B    |
| 37  | PATCH  | `/community/events/:id`                           | rc.create, e.create, e.edit   | organiser or e.create/e.edit                           | EVT                                    |      | B    |
| 38  | POST   | `/community/events/:id/publish`                   | rc.create, e.create           | e.create, or organiser in OPEN mode                    | EVT                                    |      | B    |
| 39  | POST   | `/community/events/:id/submit`                    | rc.create                     | organiser, mode APPROVAL                               | EVT                                    |      | B    |
| 40  | POST   | `/community/events/:id/withdraw`                  | rc.create, e.create           | organiser                                              | EVT                                    |      | B    |
| 41  | POST   | `/community/events/:id/approve`                   | e.edit                        | BR-26-23                                               | EVT                                    |      | B    |
| 42  | POST   | `/community/events/:id/reject`                    | e.edit                        | BR-26-23                                               | EVT                                    |      | B    |
| 43  | POST   | `/community/events/:id/cancel`                    | rc.create, e.create, e.edit   | organiser or e.edit                                    | EVT                                    |      | B    |
| 44  | DELETE | `/community/events/:id`                           | rc.create, e.create, e.delete | organiser or e.delete                                  | EVT                                    |      | B    |
| 45  | PUT    | `/community/events/:id/rsvp`                      | rc.create                     | writer except NOT_GOING                                | EVT                                    | yes  | B    |
| 46  | GET    | `/community/events/:id/rsvps`                     | rc.view, e.view               | organiser or e.view                                    | EVT                                    |      | B    |
| 47  | POST   | `/community/events/:id/rsvps/:rsvpId/cancel`      | rc.create, e.create, e.edit   | organiser or e.edit                                    | EVT                                    |      | B    |
| 48  | GET    | `/community/events/:id/photos`                    | rc.view, e.view               |                                                        | GAL                                    |      | B    |
| 49  | POST   | `/community/events/:id/photos`                    | rc.create, e.view             | BR-26-40                                               | GAL                                    | yes  | B    |
| 50  | GET    | `/community/listings`                             | rc.view, p.view               |                                                        | MKT                                    |      | C    |
| 51  | POST   | `/community/listings`                             | rc.create                     | writer; CONTACT_REQUEST → RELAY (`featureWhen`)        | MKT                                    | yes  | C    |
| 52  | GET    | `/community/listings/:id`                         | rc.view, p.view               |                                                        | MKT                                    |      | C    |
| 53  | PATCH  | `/community/listings/:id`                         | rc.create                     | owner                                                  | MKT                                    |      | C    |
| 54  | POST   | `/community/listings/:id/mark-sold`               | rc.create                     | owner                                                  | MKT                                    |      | C    |
| 55  | POST   | `/community/listings/:id/renew`                   | rc.create                     | owner                                                  | MKT                                    |      | C    |
| 56  | DELETE | `/community/listings/:id`                         | rc.create                     | owner                                                  | MKT                                    |      | C    |
| 57  | POST   | `/community/listings/:id/interest`                | rc.create (+ `noSupport()`)   | writer, BR-26-47, 48                                   | MKT + RELAY                            | yes  | C    |
| 58  | GET    | `/community/groups`                               | rc.view, p.view               |                                                        | GRP                                    |      | C    |
| 59  | POST   | `/community/groups`                               | rc.create, p.edit             | `decideStatus(GROUP)`, unit needed                     | GRP                                    | yes  | C    |
| 60  | GET    | `/community/groups/:id`                           | rc.view, p.view               |                                                        | GRP                                    |      | C    |
| 61  | PATCH  | `/community/groups/:id`                           | rc.create, p.edit             | group ADMIN or p.edit                                  | GRP                                    |      | C    |
| 62  | POST   | `/community/groups/:id/archive`                   | rc.create, p.delete           | group ADMIN or p.delete                                | GRP                                    |      | C    |
| 63  | POST   | `/community/groups/:id/restore`                   | p.delete                      |                                                        | GRP                                    |      | C    |
| 64  | POST   | `/community/groups/:id/join`                      | rc.create                     | writer                                                 | GRP                                    |      | C    |
| 65  | POST   | `/community/groups/:id/leave`                     | rc.view                       |                                                        | GRP                                    |      | C    |
| 66  | GET    | `/community/groups/:id/members`                   | rc.view, p.view               | BR-26-5                                                | GRP                                    |      | C    |
| 67  | POST   | `/community/groups/:id/members/:memberId/approve` | rc.create, p.edit             | group ADMIN or p.edit                                  | GRP                                    |      | C    |
| 68  | POST   | `/community/groups/:id/members/:memberId/reject`  | rc.create, p.edit             | group ADMIN or p.edit                                  | GRP                                    |      | C    |
| 69  | POST   | `/community/groups/:id/members/:memberId/remove`  | rc.create, p.edit             | group ADMIN or p.edit                                  | GRP                                    |      | C    |
| 70  | PATCH  | `/community/groups/:id/members/:memberId`         | rc.view, p.edit               | role: group ADMIN or p.edit; mute: the member          | GRP                                    |      | C    |
| 71  | GET    | `/community/lost-found`                           | rc.view, p.view               |                                                        | LF                                     |      | C    |
| 72  | POST   | `/community/lost-found`                           | rc.create                     | writer                                                 | LF                                     | yes  | C    |
| 73  | GET    | `/community/lost-found/:id`                       | rc.view, p.view               |                                                        | LF                                     |      | C    |
| 74  | PATCH  | `/community/lost-found/:id`                       | rc.create                     | reporter                                               | LF                                     |      | C    |
| 75  | POST   | `/community/lost-found/:id/claim`                 | rc.create                     | writer, BR-26-56                                       | LF                                     | yes  | C    |
| 76  | POST   | `/community/lost-found/:id/claim/accept`          | rc.create                     | reporter                                               | LF                                     |      | C    |
| 77  | POST   | `/community/lost-found/:id/claim/reject`          | rc.create                     | reporter                                               | LF                                     |      | C    |
| 78  | POST   | `/community/lost-found/:id/claim/withdraw`        | rc.view                       | counterparty or reporter (ban exempt)                  | LF                                     |      | C    |
| 79  | POST   | `/community/lost-found/:id/returned`              | rc.create, p.edit             | reporter, counterparty or p.edit (D23)                 | LF                                     |      | C    |
| 80  | POST   | `/community/lost-found/:id/close`                 | rc.create, p.edit             | reporter or p.edit                                     | LF                                     |      | C    |
| 81  | DELETE | `/community/lost-found/:id`                       | rc.create                     | reporter                                               | LF                                     |      | C    |
| 82  | GET    | `/community/admin/summary`                        | p.view                        |                                                        | FEED                                   |      | C    |

"writer" = `assertWriter` (unit, BR-26-3 for creates, ban) + `consumeRate` as the last step. Ban-exempt writes
(BR-26-27): reports, blocks, unblock, leave, RSVP NOT_GOING, author deletes, claim withdraw, reaction DELETE.
Route order inside `community.feed.routes.ts`: the literal `/moderation/posts/:id/(pin|unpin|lock-comments|unlock-comments)`,
`/moderation/reports/dismiss`, `/moderation/sanctions*` and `/moderation/users/:userId` BEFORE
`/moderation/:targetType/:id/:action`. Bad `targetType` or action combination: `404 NOT_FOUND` (8.11).
Module 05 society-state guard: writes get `423 SOCIETY_SUSPENDED` from `societyMiddleware` (no `routeMeta` override).

## 3. RESPONSE CONTRACT

Envelope `{ "success": true, "message": "...", "data": ... }`; errors `{ "success": false, "code", "message", "errors"? }`.
Times are ISO 8601 UTC (`"2026-11-01T04:30:00.000Z"`), dates `YYYY-MM-DD` (society time), money integer paise.
Every key below is ALWAYS present (null when not applicable) unless marked "only for ..." (then the key is absent for
other callers). Shapes below are `data`.

### 3.0 List forms (D1)

- Page lists (every list with `page`, `limit`): `data` = `{ "items": [...], "page": 1, "limit": 20, "total": 37 }`
  (spec 8.0 `Page<T>`; no top-level `pagination`). Built with `page(items, page, limit, total)`.
- Cursor lists (feed 8.3, comments 8.6, gallery 8.19): `data` = `{ "items": [...], "nextCursor": "..." | null }`.
- Bounded lists without paging (blocks 8.9): `data` = `{ "items": [...] }`.

| List                                                                           | Form              |
| ------------------------------------------------------------------------------ | ----------------- |
| GET posts, posts/:id/comments, events/:id/photos                               | cursor            |
| GET blocks                                                                     | bounded (max 200) |
| GET moderation/reports, moderation/pending, moderation/sanctions               | page              |
| GET events, events/:id/rsvps, listings, groups, groups/:id/members, lost-found | page              |

### 3.1 Shared DTOs

```json
// AuthorDto
{ "displayName": "Priya S.", "unitLabel": "A-101", "isMe": false, "former": false }
// PhotoDto (URL valid 5 minutes; reload the item after expiresAt)
{ "fileId": 881, "url": "/api/v1/dev/files/881", "expiresAt": "2026-11-01T04:35:00.000Z" }
```

### 3.2 Config (8.2) — done

```json
{
  "canWrite": true,
  "writeBlockedReason": null,
  "banEndsAt": null,
  "canStartPosts": true,
  "canCreateEvents": true,
  "eventsNeedApproval": true,
  "canCreateGroups": true,
  "groupsNeedApproval": true,
  "postApprovalMode": "OFF",
  "listingApprovalMode": "OFF",
  "contactRequestsEnabled": true,
  "photoGalleryEnabled": true,
  "showFlatLabel": true,
  "limits": {
    "postBodyMax": 2000,
    "commentBodyMax": 1000,
    "postPhotosMax": 6,
    "listingPhotosMax": 5,
    "lostFoundPhotosMax": 3,
    "listingExpiryDays": 30
  },
  "isModerator": false,
  "unitIds": [41, 42],
  "defaultUnitId": 41
}
```

`writeBlockedReason`: `NO_PERMISSION` | `NO_UNIT` | `POSTING_RESTRICTED` (these make `canWrite` false, checked in that
order) | `ROLE_NOT_ALLOWED` (`canWrite` true, `canStartPosts` false) | null. Header `Cache-Control: private, no-cache`.

### 3.3 Posts (8.3–8.5, 8.19) — PostDto

```json
{
  "id": 5012,
  "kind": "POST",
  "category": "RECOMMENDATION",
  "groupId": null,
  "eventId": null,
  "author": {
    "displayName": "Priya S.",
    "unitLabel": "A-101",
    "isMe": false,
    "former": false,
    "userId": 412
  },
  "body": "Good plumber: Ramesh, call [number hidden].",
  "filterFlags": ["PHONE_MASKED"],
  "photos": [{ "fileId": 881, "url": "...", "expiresAt": "..." }],
  "status": "PUBLISHED",
  "isPinned": false,
  "commentsLocked": false,
  "commentCount": 3,
  "reactionCount": 7,
  "myReaction": "LIKE",
  "publishedAt": "2026-10-30T09:12:00.000Z",
  "editedAt": null,
  "version": 1,
  "notifyOnComments": true,
  "statusReason": null,
  "moderationNote": null,
  "openReportCount": 0,
  "authorUserId": 412
}
```

- `author.userId` (D18): the author's user id for EVERY viewer (needed by `PUT /community/blocks/:userId`); null only for "Former resident".
  Posts and comments (and replies) only; other DTOs keep the plain `AuthorDto`.
- `eventId`: always present (number for EVENT_PHOTO posts, else null).
- `notifyOnComments`: only for the author.
- `statusReason`: for the author and for `community.posts.view` holders (the author needs it to see "waiting for
  approval"). `moderationNote`, `openReportCount`, `authorUserId`: only for `community.posts.view` holders.
- POST `/community/posts` and POST `/events/:id/photos` (`201`): PostDto + `"held": true | false`.
- GET `/community/posts`: `{ "items": [PostDto...], "nextCursor": "..." }`; pinned posts first on the first page only.
- PATCH: `200` PostDto. DELETE: `204`.

### 3.4 Comments (8.6) — CommentDto

```json
{
  "id": 9001,
  "postId": 5012,
  "parentCommentId": null,
  "author": { "displayName": "Arjun M.", "unitLabel": "A-302", "isMe": true, "former": false, "userId": 77 },
  "body": "Thanks, saved his number.",
  "status": "PUBLISHED",
  "filterFlags": [],
  "replyCount": 1,
  "reactionCount": 0,
  "myReaction": null,
  "createdAt": "2026-10-30T09:20:00.000Z",
  "removed": false,
  "replies": [/* up to 3 CommentDto (each with "replies": []) */]
}
```

A REMOVED or DELETED parent that still has visible replies is sent as
`{ "id": 1, "postId": 5012, "parentCommentId": null, "author": null, "body": "", "status": "REMOVED", "filterFlags": [],
"replyCount": 2, "reactionCount": 0, "myReaction": null, "createdAt": "...", "removed": true, "replies": [...] }`.
`?parentId=` lists replies of one parent (cursor form, oldest first, `replies: []`). POST (`201`): CommentDto with
`replies: []`. DELETE: `204`.

### 3.5 Reactions (8.7)

PUT / DELETE: `{ "reactionCount": 8, "myReaction": "LOVE" }` (`myReaction` null after DELETE).

### 3.6 Reports and blocks (8.8, 8.9)

```json
// POST /community/reports (201)
{ "id": 301, "targetType": "POST", "targetId": 5012, "status": "OPEN", "targetHidden": false }
// GET /community/blocks
{ "items": [ { "userId": 412, "displayName": "Priya S.", "unitLabel": "A-101", "blockedAt": "2026-10-30T09:00:00.000Z" } ] }
// PUT /community/blocks/:userId  ->  { "blocked": true }      DELETE  ->  { "blocked": false }
```

Blocked users are listed with their real short name (the blocker chose them; directory opt-out still gives "A resident").
`userId` is returned here because the caller needs it to unblock (BR-26-59 exception, D11).

### 3.7 Moderation (8.10–8.12)

```json
// GET /community/moderation/reports item
{ "targetType": "POST", "targetId": 5012, "targetUserId": 412, "authorName": "Priya S.", "unitLabel": "A-101",
  "reportCount": 3, "distinctFlats": 2, "reasons": { "SPAM": 2, "SCAM": 1 }, "lastReportedAt": "...",
  "targetStatus": "HIDDEN", "preview": "first 200 characters or the title", "photoCount": 1,
  "authorHistory": { "removed90d": 0, "warnings180d": 1, "activeBan": false } }
// GET /community/moderation/pending item (EVENT rows: actionPath "/community/events/220/approve"; others null)
{ "targetType": "POST", "targetId": 5013, "authorName": "Tara N.", "unitLabel": "A-103", "statusReason": "FIRST_POSTS",
  "preview": "...", "createdAt": "...", "actionPath": null }
// POST /community/moderation/:targetType/:id/:action (all ten actions)
{ "targetType": "posts", "id": 5012, "status": "HIDDEN", "version": 4 }          // comments: "version": null
// POST /community/moderation/reports/dismiss
{ "dismissed": 3, "targetStatus": "PUBLISHED" }
// SanctionDto (GET list item; POST 201 and lift 200 return the same full DTO)
{ "id": 77, "userId": 412, "displayName": "Priya S.", "unitLabel": "A-101", "sanctionType": "POSTING_BAN",
  "reasonCode": "ABUSE", "note": "Repeated abuse in comments", "status": "ACTIVE", "endsAt": "2026-11-30T18:29:59.999Z",
  "issuedBy": "Chair", "createdAt": "...", "liftedAt": null }
// GET /community/moderation/users/:userId
{ "userId": 412, "displayName": "Priya S.", "unitLabel": "A-101", "removed90d": 0, "warnings180d": 1,
  "activeBan": { "id": 77, "endsAt": "..." }, "openReportsAgainst": 2, "recentSanctions": [ /* SanctionDto, max 10 */ ] }
```

`targetType` in action responses is the path segment (`posts`, `comments`, `listings`, `lost-found`, `groups`).
Moderator lists show real names (BR-26-61): `authorName` = `AuthorDto.displayName` resolved with `moderatorView`.
`unitLabel` in sanctions / user history = the user's default flat (BR-26-2) or null. `liftedAt` = `resolvedAt` of a
LIFTED row; `issuedBy` = name of `actorUserId` (short form).

### 3.8 Events (8.13–8.18) — EventDto

```json
{
  "id": 220,
  "title": "Diwali Get-together",
  "description": "",
  "category": "FESTIVAL",
  "status": "PUBLISHED",
  "cancelReason": null,
  "startAt": "...",
  "endAt": "...",
  "venue": {
    "type": "BOOKING",
    "locationNodeId": null,
    "locationName": null,
    "bookingId": 3301,
    "bookingStatus": "CONFIRMED",
    "amenityName": "Clubhouse",
    "venueText": null
  },
  "audience": "ALL",
  "buildingId": null,
  "groupId": null,
  "organiser": { "displayName": "Meera K.", "unitLabel": "C-701", "isMe": false, "former": false },
  "capacity": 100,
  "confirmedHeadCount": 62,
  "seatsLeft": 38,
  "maxGuestsPerRsvp": 4,
  "allowWaitlist": true,
  "rsvpDeadlineAt": "...",
  "fee": { "mode": "PER_HEAD", "perHeadPaise": 25000, "dueDate": "2026-11-07", "collection": null },
  "coverPhoto": null,
  "myRsvp": {
    "status": "GOING",
    "guestCount": 1,
    "headCount": 2,
    "feeState": "BILLED",
    "feePaise": 50000,
    "invoiceId": 7712,
    "waitlistPosition": null
  },
  "galleryOpen": false,
  "version": 3,
  "reviewNote": null,
  "rsvpSummary": { "goingHeads": 62, "goingRsvps": 30, "maybe": 4, "waitlistedRsvps": 2 },
  "attendees": [{ "displayName": "Priya S.", "unitLabel": "A-101" }]
}
```

- `fee.collection`: `{ "id", "title", "targetPaise", "collectedPaise", "status" }` when `mode` is COLLECTION.
- `description`: string ("" when empty). `myRsvp`: null when the caller has no RSVP row.
- `cancelReason`: the cancel reason (8.16) when `status` is CANCELLED, else null (integration).
- `myRsvp.invoiceId`: the module 11 per-head invoice of the caller's RSVP (fee mode PER_HEAD, billed — kept after a
  cancel or credit so the FE can link it); null for FREE / COLLECTION events and unbilled RSVPs (integration).
- `reviewNote`: always present; the text only for the organiser and `community.events.view` holders, else null.
- `rsvpSummary`: only for the organiser and `community.events.view` holders (detail AND list).
- `attendees` (detail only, BR-26-41; this replaces the FE guess `attendeeNames`): GOING users, max 100, sorted by
  `respondedAt`; present for the organiser and `community.events.view` holders always, and for residents when
  `community.showAttendeesToResidents` is on; otherwise null. Never phone or email.
- GET list: page form of EventDto (without `attendees`). POST `201`, PATCH and state routes (8.16) `200`: EventDto.
  DELETE `204`.

```json
// PUT /events/:id/rsvp
{ "eventId": 220, "status": "GOING", "guestCount": 1, "headCount": 2, "feeState": "BILLED", "feePaise": 50000,
  "invoiceId": 7712, "waitlistPosition": null, "confirmedHeadCount": 64, "seatsLeft": 36 }
// GET /events/:id/rsvps item
{ "id": 9, "userId": 412, "displayName": "Priya S.", "unitLabel": "A-101", "status": "GOING", "guestCount": 1,
  "headCount": 2, "note": null, "feeState": "BILLED", "feePaise": 50000, "invoiceId": 7712, "waitlistPosition": null,
  "respondedAt": "..." }
// POST /events/:id/rsvps/:rsvpId/cancel  ->  the same attendee item with "status": "CANCELLED"
```

### 3.9 Listings (8.20) — ListingDto

```json
{
  "id": 4410,
  "listingType": "SELL",
  "category": "FURNITURE",
  "title": "Study table with drawer",
  "description": "Teak finish, 2 years old.",
  "pricePaise": 300000,
  "isNegotiable": true,
  "itemCondition": "GOOD",
  "photos": [],
  "contactMode": "FLAT_LABEL",
  "seller": { "displayName": "Arjun M.", "unitLabel": "A-302", "isMe": false, "former": false },
  "status": "ACTIVE",
  "publishedAt": "...",
  "expiresAt": "...",
  "renewCount": 0,
  "interestCount": null,
  "disclaimer": "Deals are between neighbours. The society and SocietyApp are not a party to any sale.",
  "version": 1,
  "statusReason": null
}
```

`interestCount`: number for the owner and `community.posts.view` holders, else null. `statusReason`: only for the owner and
moderators. `description`: string ("" when empty). POST `201`, PATCH / mark-sold / renew `200`: ListingDto. DELETE `204`.
Interest: `{ "sent": true }`. Bodies: mark-sold and renew take `{ "version": 3 }` (required, D12).

### 3.10 Groups (8.21) — GroupDto

```json
{
  "id": 18,
  "name": "Terrace Gardeners",
  "description": "Share seeds...",
  "category": "HOBBY",
  "joinPolicy": "CLOSED",
  "status": "ACTIVE",
  "memberCount": 23,
  "myMembership": { "id": 90, "role": "MEMBER", "status": "ACTIVE", "notifyMuted": false },
  "version": 2,
  "reviewNote": null
}
```

`myMembership`: null without a row; LEFT, REMOVED and REJECTED rows are returned too (so the UI can explain). `reviewNote`:
always present; text only for the creator and `community.posts.view` holders. POST `201`, PATCH / archive / restore `200`:
GroupDto. Join: `{ "membership": { "id": 90, "status": "PENDING", "role": "MEMBER" } }`. Leave: `{ "membership": { "id": 90,
"status": "LEFT", "role": "MEMBER" } }`.

```json
// GroupMemberDto (members list item; approve / reject / remove / PATCH return it)
{
  "id": 90,
  "userId": null,
  "displayName": "Tara N.",
  "unitLabel": "A-103",
  "role": "MEMBER",
  "status": "ACTIVE",
  "requestMessage": null,
  "joinedAt": "...",
  "notifyMuted": false,
  "version": 2
}
```

`userId` and `requestMessage`: values only for group ADMINs and `community.posts.view` holders, else null.
`notifyMuted`: the member's own row only, else null. `version`: always (used by PATCH, `version` required in its body).

### 3.11 Lost and found (8.22) — LostFoundDto

```json
{
  "id": 640,
  "kind": "FOUND",
  "category": "KEYS",
  "title": "Bunch of 3 keys with blue tag",
  "description": "Found near the clubhouse gate.",
  "happenedOn": "2026-10-29",
  "locationNodeId": 12,
  "locationName": "Clubhouse",
  "locationText": "Near the gate",
  "heldAtDesk": true,
  "photos": [],
  "status": "OPEN",
  "reporter": { "displayName": "Suresh P.", "unitLabel": "D-104", "isMe": false, "former": false },
  "counterparty": null,
  "verificationNote": null,
  "claimMessage": null,
  "expiresAt": "...",
  "version": 1
}
```

`counterparty` (AuthorDto) and `claimMessage` (the stored `counterpartyMessage`): reporter, counterparty and
`community.posts.view` holders, else null. `verificationNote`: reporter and moderators, else null. All claim routes
(`claim`, `accept`, `reject`, `withdraw`, `returned`, `close`) return `200` LostFoundDto; POST create `201`; DELETE `204`.
List query also takes `heldAtDesk` (boolean, D13).
`returned` (D23): residents (reporter, counterparty) only from `CLAIM_ACCEPTED`. A `community.posts.edit` holder may also mark a
**FOUND** item returned from `OPEN`, and from `CLAIM_PENDING` when `heldAtDesk` is true; body `{ "version": 3, "note": "Collected by
Tara N." }` (note optional, max 200, stored in the audit and sent in `lostfound_closed`); a waiting claim is closed, not accepted
(`counterparty` becomes null). Anything else is `409 INVALID_STATE`.

### 3.12 Admin summary (8.23)

```json
{
  "openReportTargets": 4,
  "pendingPosts": 2,
  "pendingComments": 0,
  "pendingListings": 1,
  "pendingGroups": 1,
  "pendingEvents": 1,
  "activeBans": 2,
  "upcomingEvents": 5,
  "activeListings": 38,
  "openLostFound": 6,
  "postsLast7Days": 41
}
```

## 4. Error codes (section 12)

Standard: `400 VALIDATION_FAILED`, `402 FEATURE_NOT_IN_PLAN`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`,
`409 INVALID_STATE`, `409 STALE_VERSION`, `409 DUPLICATE`, `409 IDEMPOTENCY_KEY_REUSED`, `422 FILE_NOT_LINKABLE`,
`422 NO_BILL_TO` (module 11), `423 SOCIETY_SUSPENDED`, `429 RATE_LIMITED` (`Retry-After`, `errors[0].retryAfterSeconds`).

Module codes (`ERR_STATUS`): 403 `COMMUNITY_NO_UNIT`, `COMMUNITY_ROLE_NOT_ALLOWED`, `COMMUNITY_POSTING_RESTRICTED`
(`errors[0].endsAt` ISO or null), `COMMUNITY_USER_BLOCKED`, `COMMUNITY_SELF_MODERATION`, `COMMUNITY_CANNOT_SANCTION_MODERATOR`,
`GROUP_NOT_MEMBER`, `EVENT_RSVP_REQUIRED` · 409 `COMMUNITY_COMMENTS_LOCKED`, `COMMUNITY_ALREADY_REPORTED`,
`COMMUNITY_SANCTION_ACTIVE`, `EVENT_FULL`, `EVENT_RSVP_DEADLINE_PASSED`, `EVENT_FEE_LOCKED`, `EVENT_GALLERY_CLOSED`,
`LISTING_RENEW_LIMIT`, `LISTING_NOT_ACTIVE`, `LISTING_INTEREST_SENT`, `GROUP_NAME_TAKEN`, `GROUP_LAST_ADMIN`,
`GROUP_ALREADY_MEMBER`, `LOSTFOUND_CLAIM_PENDING` · 422 `COMMUNITY_CONTENT_BLOCKED`, `COMMUNITY_REPLY_DEPTH`,
`COMMUNITY_SELF_ACTION`, `COMMUNITY_BLOCK_LIMIT`, `COMMUNITY_PIN_LIMIT`, `EVENT_TIME_INVALID`, `EVENT_VENUE_INVALID`,
`EVENT_CAPACITY_BELOW_CONFIRMED`, `EVENT_COLLECTION_INVALID`, `EVENT_CHARGE_HEAD_MISSING`, `LISTING_PROHIBITED_ITEM`,
`GROUP_LIMIT_REACHED`. Throw them with `communityError(code)` or the named builders.

## 5. Notifications (section 10) and deep links

All in category `COMMUNITY`. Part C registers the 37 templates (`community.notify.templates.ts`, called from
`registerCommunityBoards()`); until then `notifyAfterCommit` logs TEMPLATE_NOT_FOUND and tests assert
`communityNotifyCalls`. Each template's `data` carries `link` (resident app path, relative to the resident app, the FE
`links.ts` form) or `adminLink` (admin app path). Recipients by permission use `{ permission }` (module 16 resolves).

| Template                                                                                        | Link                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `post_comment`                                                                                  | `/community/comments/<commentId>?postId=<postId>`                                                                                                                                                               |
| `post_pending_review`                                                                           | admin `/community/moderation/pending`                                                                                                                                                                           |
| `safety_alert_posted`                                                                           | admin `/community/posts/<postId>`                                                                                                                                                                               |
| `report_received`, `content_auto_hidden`                                                        | admin `/community/moderation/reports`                                                                                                                                                                           |
| `content_hidden`, `content_restored`, `content_removed`, `content_approved`, `content_rejected` | `/community/<posts\|listings\|lost-found>/<id>`; comments `/community/comments/<id>?postId=<postId>`; groups `/community/groups/<id>`; a removed or rejected **post** `/community/posts?mine=1` (My posts, D24) |
| `warning_issued`, `posting_banned`, `posting_ban_lifted`                                        | `/community/posts` (feed; the banner explains)                                                                                                                                                                  |
| `event_published`, `event_updated`, `event_cancelled`, `event_reminder`, `rsvp_*`               | `/community/events/<eventId>`                                                                                                                                                                                   |
| `event_proposal_pending`                                                                        | admin `/community/moderation/pending`                                                                                                                                                                           |
| `event_proposal_decided`, `event_venue_problem`                                                 | `/community/events/<eventId>`                                                                                                                                                                                   |
| `listing_pending_review`                                                                        | admin `/community/moderation/pending`                                                                                                                                                                           |
| `listing_expiring`, `listing_expired`, `listing_interest`                                       | `/community/listings/<listingId>`                                                                                                                                                                               |
| `group_pending_review`                                                                          | admin `/community/moderation/pending`                                                                                                                                                                           |
| `group_decided`, `group_join_request`, `group_join_decided`, `group_removed`, `group_archived`  | `/community/groups/<groupId>`                                                                                                                                                                                   |
| `lostfound_claim`, `lostfound_claim_decided`, `lostfound_closed`                                | `/community/lost-found/<itemId>`                                                                                                                                                                                |

Admin paths in use: `/community/moderation`, `/community/moderation/reports`, `/community/moderation/pending`,
`/community/moderation/sanctions`, `/community/moderation/users/<userId>`, `/community/posts/<id>`. Resident paths:
`/community/posts/<id>`, `/community/events/<id>`, `/community/listings/<id>`, `/community/groups/<id>`,
`/community/lost-found/<id>`, `/community/comments/<id>?postId=<postId>`, `/community/blocked` (blocked neighbours).
Texts (D24): senders pass raw values (`targetType: 'POST'`, `decision: 'APPROVED'`, ISO times, paise); `sendCommunityNotification`
adds display words per locale (`targetText`, `targetTextHi`, `targetTextMr`, `targetTextGu`; also `kindText`, `reasonCodeText`,
`decisionText`, `bookingStatusText`, `hiddenReasonText`, `peopleText`, `feeText`, `banEndText`) and `startAtText` / `expiresAtText`
(`15 Dec 2026, 5:00 pm`, Asia/Kolkata) in `community.notify.words.ts`. `communityNotifyCalls` records the raw data.
Dedupe keys: `pc:<postId>:<commentId>` (post_comment), `rr:<targetType>:<targetId>` (report_received),
`er:<eventId>:<date>` (reminder), `le:<listingId>:<expiresAt date>` (expiring).

## 6. Realtime, audit, jobs

- Realtime (9.4): `emitAfterCommit(t, ROOM.x(id), RT.y, { ids, states, counts })`. Never text, names or photos.
  Reactions: at most one `community.reaction.changed` per target per second (part A keeps a per-process timestamp map).
- Audit (9.3, 13.2): `communityAudit(...)` in the same transaction; actions `community.<entity>.<verb>` exactly as the
  spec; moderator notes go in `reason`. Reactions are not audited.
- Jobs (9.1, queue `community`, names in `JOBS`): A `sanction-expire`; B `event-complete`, `event-reminders`,
  `event-fanout`, `event-cancel-refunds`, `waitlist-sweep`; C `expire-listings`, `lostfound-expire`, `counter-repair`,
  `retention`. Each part registers processors and schedules in its wire file.

## 7. Parts plan

Every part owns only its files; shared files below are edited by prep only. A part needing a shared change adds a new
file of its own (for example `community.feed.dto.ts`) instead.

Shared (prep; read-only for parts): `community.constants.ts`, `community.errors.ts`, `community.text.ts`,
`community.profanity.ts`, `community.settings.ts`, `community.access.ts`, `community.approval.ts`,
`community.ratelimit.ts`, `community.visibility.ts`, `community.authors.ts`, `community.audit.ts`,
`community.realtime.ts`, `community.notify.ts`, `community.ports.ts`, `community.validation.ts`, `community.paging.ts`,
`community.http.ts`, `community.config.*`, `community.routes.ts`, `community.register.ts`, models, migrations,
`tests/helpers/auth.ts` list.

**Part A — feed and moderation (8.3–8.12):** `community.feed.routes.ts`, `community.feed.wire.ts`, new
`community.posts.service.ts`, `community.comments.service.ts`, `community.reactions.service.ts`,
`community.reports.service.ts` (reports BR-26-21/22 auto-hide, blocks), `community.moderation.service.ts`
(lists, actions for posts/comments/listings/lost-found/groups via the models, pin, lock, dismiss),
`community.sanctions.service.ts`, `community.feed.dto.ts`, `community.feed.validation.ts`, job `sanction-expire`;
tests `tests/modules/community/{posts,comments,reactions,reports,blocks,moderation,sanctions}.test.ts`.
Moderation actions on listings, lost-found and groups are part A (it changes their status columns only).

**Part B — events (8.13–8.19):** `community.events.routes.ts`, `community.events.wire.ts`, new
`community.events.service.ts`, `community.rsvp.service.ts` (waitlist, promotion BR-26-32, fees BR-26-35/36 through
modules 11/12), `community.gallery.service.ts`, `community.events.dto.ts`, `community.events.validation.ts`,
`community.events.ports.ts` (modules 11 invoices/credits, 12 collections, 18 `bookings.getForLink` (add to module 18
public if missing, additive), location nodes), jobs `event-complete`, `event-reminders`, `event-fanout`,
`event-cancel-refunds`, `waitlist-sweep`; tests `tests/modules/community/{events,rsvp,event-fees,gallery,event-jobs}.test.ts`.

**Part C — boards and integration (8.20–8.24, 9, 10, 13.4):** `community.boards.routes.ts` (may mount
`community.listings.routes.ts`, `community.groups.routes.ts`, `community.lostfound.routes.ts`),
`community.boards.wire.ts`, new `community.listings.service.ts`, `community.groups.service.ts`,
`community.lostfound.service.ts`, `community.summary.service.ts`, `community.boards.dto.ts`, `community.public.ts`
(8.24 `communityReports`, `communityHome`, `communityHooks`), `community.export.ts` (export provider),
`community.purge.ts` (purge handler order 190), `community.notify.templates.ts` (all 37 templates, registered from
`registerCommunityBoards()`), jobs `expire-listings`, `lostfound-expire`, `counter-repair`, `retention`, seed
(Sky Heights Standard+ demo content; none for Green Park Starter), module 25 wiring: in
`src/modules/resident/resident.constants.ts` drop `off: true` from `communityFeed`, `events`, `marketplace`, `groups`
(entitlement-driven: `community.community_feed`, `community.events_with_rsvp`, `community.marketplace_and_classifieds`,
`community.interest_groups_and_clubs`), ADD `lostFound` (`community.lost_and_found`), set `NOT_BUILT.community` false,
and hook `communityHome.card` into the resident home; module 03 `endMember` and module 02 anonymisation call
`communityHooks`. Tests (built) `tests/modules/community/boards.{listings,groups,lostfound,integration}.test.ts` and the module 25
tests it changes.

## 8. Decisions and deviations

- **D1 lists:** spec 8.0 forms inside `data` (section 3.0), not the project `okList` top-level `pagination`.
- **D2 MySQL:** `post_reactions.targetKey` and `post_reports.dedupeKey` are plain columns filled by model hooks
  (`reactionTargetKey`, `ledgerDedupeKey`) and pinned by CHECKs (MySQL refuses a STORED generated column over a
  CASCADE FK). Raw inserts must fill them. `lost_found_items.counterpartyUserId` FK is ON DELETE RESTRICT (MySQL refuses
  a CHECK on a SET NULL FK column). `events.coverFileId` has no FK (no files table yet). `groups` is a reserved word:
  quote it in raw SQL.
- **D3 one ledger row per pair:** `uq_pr_once (kind, dedupeKey)` makes one REPORT per user and target ever and one BLOCK
  row per pair: block again REACTIVATES the LIFTED row (status ACTIVE, `version + 1`), never inserts.
- **D4 reaction rows on a comment** have `postId` NULL and `commentId` set (`ck_reactions_target`).
- **D5 config:** `writeBlockedReason` adds `NO_PERMISSION`; `canCreateEvents` = events key on && !banned && (e.create ||
  (canStartPosts && mode ≠ OFF)); `canCreateGroups` = groups key on && !banned && has a flat && (p.edit || (canStartPosts
  && mode ≠ ADMIN_ONLY)); `contactRequestsEnabled` = RELAY on; `photoGalleryEnabled` = GAL on && `eventGalleryDays` > 0.
- **D6 approvers bypass:** holders of `community.posts.approve` publish at once, also past society words (flag kept).
- **D7 lost and found has no PENDING_REVIEW:** a society-word hit creates it HIDDEN (`statusReason SOCIETY_WORD`,
  `statusBeforeHide OPEN`); it appears in the moderation pending list as `targetType LOST_FOUND` (D7 adds that value to
  the pending `targetType` filter) and `approve` restores it to OPEN.
- **D8 FIRST_POSTS** counts the author's PUBLISHED kind POST rows; SAFETY_ALERT and EVENT_PHOTO are exempt.
- **D9 names:** directory opt-out shows "A resident" (BR-26-59 wins over 13.3 "A neighbour"); a user without an ACTIVE
  membership or anonymised shows "Former resident" with no flat label; the caller always sees their own name.
- **D10 moderators** (`mode: 'moderator'`) see blocked and reported content; resident mode applies blocks to everyone.
- **D11 blocks list** returns `userId` (needed to unblock).
- **D12 version bodies:** every state-change POST on a versioned row takes `{ version }` (required) — events 8.16,
  listings mark-sold / renew, groups archive / restore, member approve / reject / remove, lost-found claim routes except
  `claim`, sanctions lift does not (ledger rows: no client version). Moderation actions: optional as the spec says.
- **D13 lost-found list** accepts `heldAtDesk` (boolean) and returns `locationNodeId` too.
- **D14 settings namespace** `community`: view `community.posts.view`, edit `community.posts.approve` (the registry has
  one view permission; the spec's extra `settings.society.view` reader is not wired).
- **D15 files:** placeholder files port over the module 05 memory store; links recorded after commit; purpose
  `COMMUNITY_PHOTO`, jpeg/png/webp, 5 MB, uploader only.
- **D16 role defaults** of spec 2.1 already match the catalogue: no data migration.
- **D17 rate limit store failure** fails closed with `429 RATE_LIMITED` (`retryAfterSeconds` 60).
- **D18 author ids on posts and comments (coordinator):** PostDto and CommentDto `author` carry `userId` for every viewer (null for
  "Former resident"), so residents can block from a post or comment. This overrides BR-26-59 "user id never returned" for posts and
  comments, including authors with directory opt-out ("A resident" still shows, but `userId` is sent).
- **D19 part A choices:** moderators (`community.posts.view`) list the feed in moderator mode (closed groups and blocked authors included,
  PUBLISHED only unless `status`); GET `/posts/:id` for a resident author shows own PENDING_REVIEW and HIDDEN posts, never REMOVED (8.5),
  while `scope=MINE` lists every own status but DELETED (8.3); editing a PENDING_REVIEW post is allowed, its 24-hour window runs from
  `createdAt`; the duplicate rule (BR-26-20) applies to posts only (8.6 lists no 409 DUPLICATE); a report may target a HIDDEN item in
  scope so a report after the auto-hide is stored (14 "fifth flat"); the comment parent author is told of a reply; replying to a blocker's
  comment is `403 COMMUNITY_USER_BLOCKED`; pin, unpin and lock also refuse the moderator's own post (BR-26-23); dismiss of a stranger's
  target id is 404; unblocking someone not blocked (also another society's user) is the 200 no-op of 8.9; job `sanction-expire` runs
  globally every 15 minutes (not per society: ending a ban is harmless for suspended societies).
- **D20 part C (built):** moderators (`community.posts.view`) listing listings, groups or lost and found without `mine`
  get the moderator scope (every status, optional `status` filter); residents see ACTIVE (lost and found: OPEN,
  CLAIM_PENDING, CLAIM_ACCEPTED by default). Owners can open their own rows in any status. Interest on a FLAT_LABEL
  listing is `409 INVALID_STATE`; on a SOLD or EXPIRED listing `409 LISTING_NOT_ACTIVE` (T26-40); the 24-hour guard is
  the sliding window `community:interest:<listingId>:<userId>`. A REMOVED member joining an OPEN group becomes PENDING.
  Members of a CLOSED group are `403 GROUP_NOT_MEMBER` for non-members. Interest returns `200 { sent: true }`; deletes
  answer `204`.
- **D21 templates:** all 37 are STANDARD (section 10; the module 16 future registry listed `safety_alert_posted` as
  SAFETY), `allowedChannels` IN_APP + PUSH, variables optional except `link` / `adminLink` (admin templates carry
  `audience: 'ADMIN'`).
- **D22 integration wiring (additive):** module 03 `AccessPorts.community.onMemberEnded` (called in `endMember` after
  documents), module 02 `AuthPorts.communityHooks.onUserAnonymised` (called after `residentApp`), both set by
  `registerCommunityBoards()`. Module 24 gets `communityReports` in `readers()` (no report definition: spec 24 lists
  `reports.standard_community_reports` as "reserved, section 17" and section 17 keeps community reports out of scope;
  spec 26 8.24 defines only the readers, so no module 24 catalogue entry is added). Module 25: the home `upcoming` card adds the next visible
  event (`type: 'EVENT'`) from `communityHome.card` through `sources().communityCard`; `features` gains `lostFound`;
  `COMMUNITY_FEATURES` lists `marketplace`, `groups`, `lostFound`. RSVPs on member end (integration): part B's
  `cancelRsvpsOfEndedMember` locks each event, cancels the open RSVPs, reverses the fee with part B's `reverseFee`
  (cancel unpaid, credit 100 % paid, audit `community.rsvp.fee_reversed`) in a savepoint whose after-commit hooks wait for
  the outer commit (a failure is logged and leaves `feeState` BILLED), and promotes the waitlist for the freed seats at
  once (`community:waitlist-sweep` stays the backstop). Tests: `member-end.test.ts`.

- **D23 lost and found hand-over at the desk (browser test MEDIUM-2):** a `community.posts.edit` holder may mark a FOUND item
  `RETURNED` without an accepted claim: from `OPEN` (any FOUND item) and from `CLAIM_PENDING` when `heldAtDesk` is true, with an
  optional note on who collected it. Residents keep the claim flow (`returned` only from `CLAIM_ACCEPTED`); LOST items and off-desk
  pending claims are unchanged. A claim still waiting (`CLAIM_PENDING`) when the committee marks a desk item returned is closed as not
  accepted: the counterparty fields are cleared (the audit `before` keeps `counterpartyUserId`) and the claimant gets `lostfound_closed`
  with the note. No new status: the FE shows "Mark returned" to admins for FOUND items in `OPEN`, desk items in
  `CLAIM_PENDING`, and any item in `CLAIM_ACCEPTED`.
- **D24 notification wording (browser test MEDIUM-1, LOW-1, LOW-2):** no raw enum values, 12-hour times with lower-case am/pm,
  "1 person", no fee line when the fee is zero, "until a moderator lifts it" for an open-ended ban (section 5). A removed or rejected
  post links to `/community/posts?mine=1` (the FE opens My posts; the post is 404 to its author, 8.5) instead of the dead post page.
- **D25 start-up registration:** `src/register-modules.ts` `registerModules()` is the one list of module registrations, called by
  `server.ts`, `worker.ts` and `scripts/seed.ts`; the server runs the idempotent `syncTemplates()` at start (browser test HIGH-1: the
  seed missed `registerCommunity()`, so the community templates were placeholders without text or deep link).
- **D26 browser test small fixes:** a resident's `commentCount` (PostDto) uses the comment list scope, so comments of blocked users
  and comments they reported are not counted (moderators keep the stored counter); an RSVP deadline in the past is `422
EVENT_TIME_INVALID` (field `rsvpDeadlineAt`) on create and when PATCH changes it; `notifyMuted` is reset when a membership ends
  (removed, left, member end) and on a new join or request; the profanity match reads a leet `1` as `i` and as `l` and keeps
  Devanagari vowel signs, and the list has common Hindi and Marathi terms in Devanagari plus `kamina` and `saala` in Latin script.
- **D27 demo event fee head (re-check note E):** `seeders/community.ts` sets `community.eventChargeHeadKey` = `FESTIVAL` for Sky
  Heights through the settings service (system ctx, its own transaction), seeding the society's charge heads first when FESTIVAL is
  missing. It runs on every seed, also when the community posts already exist, and leaves a stored value (set by an admin) alone.

## 9. Notes for the parts

**Part A (done):** files `community.feed.{routes,wire,dto,validation,common}.ts`, `community.{posts,comments,reactions,reports,moderation,
sanctions}.service.ts`, `community.targets.ts` (one table of moderated targets: posts, comments, listings, lost-found, groups; reports,
auto-hide, actions and dismiss all go through it). Moderation changes only the status columns of listings (`status`, `statusReason`,
`statusBeforeHide`, moderator columns, `version`; approve also sets `publishedAt`, `expiresAt` = now + `listingExpiryDays`,
`expiryNoticeSentAt` null), lost-found items (same, approve → `statusBeforeHide` or OPEN) and groups (`status`, `reviewNote`,
`reviewedBy/At`, `version`; part C owns memberships and `memberCount`). Parts B and C may import: `TARGETS`/`setTargetStatus`
(`community.targets.ts`), `moderationCounts`/`emitModerationChanged`, `defaultUnitOf`, `isActiveMember`, `assertGroupWritable`,
`shiftCommentCounters`, `softDelete` (`community.feed.common.ts`), `loadPost`/`postScope` (`community.posts.service.ts`), `userStats`
(`community.sanctions.service.ts`). Comment counters: `posts.commentCount` / parent `replyCount` count PUBLISHED comments and move on every
status change (hide, restore, remove, approve, author delete). `community.moderation.changed` payload is computed after commit from the
tables (pending = posts, comments, listings, groups, events in PENDING_REVIEW + lost-found HIDDEN/SOCIETY_WORD). Event gallery photos (`kind` EVENT_PHOTO) never appear in `GET /community/posts` (any scope, search, pins); held ones are listed in the pending queue as `POST` items and decided with `/community/moderation/posts/:id/approve|reject` (part B keeps any gallery counters in step on its side). Event approval stays at
`/community/events/:id/approve` (part B); the pending queue only lists events. Tests: `tests/modules/community/{posts,comments,reactions,
reports,blocks,moderation,sanctions,feed.security}.test.ts` with `feed.fixtures.ts`.

- Build `where` as `{ [Op.and]: [yourFilters, visibleTo(ctx, kind, o)] }`; never spread two `Op.and` objects.
  The alias defaults to the model name (`Post`, `PostComment`, `MarketplaceListing`, `LostFoundItem`, `CommunityEvent`,
  `Group`, `GroupMember`); pass `alias` inside includes or raw SQL.
- Single reads use the same scope; out of scope is `404 NOT_FOUND`, never 403 (BR-26-1, 13.1).
- Duplicate rule: load the author's rows with `createdAt >= duplicateWindowStart()` and pass their stored texts to
  `assertNotDuplicate`.
- Order in a write transaction: lock rows → validation and state → filters → `decideStatus` → `consumeRate` → insert →
  files link → counters → `communityAudit` → `notifyAfterCommit` / `emitAfterCommit`.
- Photos: `communityPorts().files.link(ctx, ids, 'post' | 'listing' | 'lost_found' | 'event', id, t)`; output with
  `photoDtos(ids)` only after the visibility check.
- Support sessions: routes showing reporter identity or contact requests start with `noSupport()` (before `society()`).

### 9.B Part B (events) — built

- **Done:** rows 34–49 (events, state routes, RSVP, attendees, organiser removal, gallery), jobs `event-complete`
  (15 min), `event-reminders` (15 min), `waitlist-sweep` (10 min), `event-fanout` and `event-cancel-refunds` (queue
  `community`, registered by `registerCommunityEvents()`; tests call it, `resetEvents()` in `events.helpers.ts`).
- **Locks:** every RSVP/state/patch write locks the event row `FOR UPDATE` BEFORE any plain read (`visibleEvent(...,
{ lock: true })` locks first, then checks visibility): InnoDB pins the read view at the first plain read, so reading
  first would miss RSVPs committed while waiting (wrong waitlist positions under concurrency).
- **Module 11 calls** run in `savepoint()` (shared helper in `community.events.shared.ts`): a failure rolls back only the
  savepoint and its after-commit hooks wait for the outer commit. Paid invoice → `creditBySource` 100 %
  (`feeState CREDITED`); `INVOICE_HAS_ALLOCATIONS` never reaches the client. Module 11 errors other than that and
  `NO_BILL_TO` (returned unchanged on RSVP; a promoted RSVP without a bill-to stays WAITLISTED) make the refund job retry.
  Charge head: setting `community.eventChargeHeadKey` (unset / archived / not allowed → 422 `EVENT_CHARGE_HEAD_MISSING`).
- **Module 18:** `bookings.getForLink` already existed; no module 18 change.
- **Deviations (B):** create also needs start ≥ 1 h ahead (T26-27 over 8.14 "future"); LOCATION node or booking of
  another society → 422 `EVENT_VENUE_INVALID` (T26-28), building / group of another society → 404, collection of
  another society → 422 `EVENT_COLLECTION_INVALID`; PATCH has no `audience`/`buildingId`/`groupId`/`unitId`, and fee
  fields must come with `feeMode` (and that mode's fields); lowering `maxGuestsPerRsvp` on a PUBLISHED event → 400;
  `feeDueDate` outside today..start + 90 d → 400; WAITLISTED → MAYBE → 409 `INVALID_STATE` (GOING → MAYBE frees the
  seats and reverses the fee); an RSVP removed by the organiser (CANCELLED) cannot RSVP again (409); RSVP-cancel body
  `{ reason 5–200, version? }`; `event_cancelled` is sent directly in chunks of 500 (fan-out job only for `published` /
  `updated`); venue problem notice goes to the organiser only; withdraw is allowed under a posting ban, publish /
  submit / cancel / patch by a banned resident organiser are not (admins exempt); the refund job runs on tag
  `payments` and ignores the plan.
- **Gallery (8.19):** posts kind `EVENT_PHOTO` (category GENERAL, `eventId`), `start: true` writer check, duplicate rule
  on the caption, `decideStatus('EVENT_PHOTO')` (FIRST_POSTS never holds), rate kind `post`. Response is a PostDto plus
  `held`. Part A: the feed must exclude `kind EVENT_PHOTO`; held gallery posts belong in its moderation queue.
- **Gallery counts (integration):** no stored gallery counter exists; the 200-post cap (BR-26-40) counts live EVENT_PHOTO
  posts (PENDING_REVIEW, PUBLISHED, HIDDEN), so a moderator reject/remove or an author delete frees a slot, and approve
  (`/community/moderation/posts/:id/approve`) simply makes the post appear in `GET /events/:id/photos` (PUBLISHED only).
- **FE:** `fee.collection` is live from module 12; `venue.bookingStatus` is live from module 18; `rsvpSummary` only for
  managers; `attendees` null for residents unless `showAttendeesToResidents`; detail-only.
