# Module 25 · Resident app (backend BFF)

Spec: `Markdown_for_AI/25_Resident_App.md`. Branch `tmp/25-be` (cut from `dev`, modules 01–24 merged). This file is the contract the
frontend builds against. A later change may ADD a field, route or error code (write it here first); it never renames or drops one.

Module 25 owns ONE table (`resident_preferences`, user-level) and NO business data. Every card, search result and export section is read
through the owner module's own `/me/*` service function (or its public reader) with the caller's `ctx`, so permission, unit scope and plan
checks are identical to the owner's route (BR-25-2).

## 0. Files

| File                              | What                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `resident.constants.ts`           | card keys, quick actions, tips, locales, feature map (feature → permission + entitlement) |
| `resident.preferences.service.ts` | lazy create, merge by key, version check, BR-25-32 caps, audit rules (BR-25-33)           |
| `resident.appconfig.service.ts`   | `/me/app-config`: society, units, tabs, features, settings, push, attention               |
| `resident.home.service.ts`        | card registry, `Promise.allSettled`, 800 ms budget per card, per-card status              |
| `resident.units.service.ts`       | BR-25-8 ordering and default unit, `/me/units`, `/me/active-unit`                         |
| `resident.search.service.ts`      | `/me/search` over INVOICE, NOTICE, TICKET, DOCUMENT, AMENITY                              |
| `resident.export.service.ts`      | data export state machine (6.1), builder (8.11), sweeper, `onUserAnonymised` hook (9.4)   |
| `resident.routes.ts`              | the 10 routes of 8.0 (U routes are user-level, S routes behind `societyMiddleware`)       |
| `resident.public.ts`              | `registerResident()` (queue `resident`, jobs), `residentApp.onUserAnonymised`             |

## 1. Endpoints (section 8.0)

All under `/api/v1`. Envelope `{ success, message, data }` (CODING_STANDARDS). **U** = user-level (`authenticatedOnly()`, no society
guard). **S** = `societyMiddleware()` (module 03 + module 05 state guard; reads work when SUSPENDED; CLOSED → `423 SOCIETY_CLOSED`).

| Method | Path                           | Kind | Chain                                                                                                                                               |
| ------ | ------------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/me/home`                     | S    | `society()`, `can('resident.home.view')`, `feature('reports.resident_dashboard_card', read)`, validate                                              |
| GET    | `/me/app-config`               | U    | `authenticatedOnly()`; header `X-Client-Version` optional; `Cache-Control: private, max-age=60`                                                     |
| GET    | `/me/preferences`              | U    | `authenticatedOnly()`                                                                                                                               |
| PATCH  | `/me/preferences`              | U    | `routeMeta({ suspended: 'allow' })`, `authenticatedOnly()`, strict validate                                                                         |
| GET    | `/me/units`                    | S    | `society()`, `can('resident.home.view')`                                                                                                            |
| PUT    | `/me/active-unit`              | S    | `routeMeta({ suspended: 'allow' })`, `society()`, `can('resident.home.view')`, strict validate                                                      |
| GET    | `/me/search`                   | S    | `society()`, `can('resident.home.view')`, validate, rate limit 30/min/user                                                                          |
| POST   | `/me/data-export`              | U    | `routeMeta({ suspended: 'allow', noSupportAccess: true })`, `authenticatedOnly()`, step-up, strict `{}`, `idempotency()` (Idempotency-Key REQUIRED) |
| GET    | `/me/data-export`              | U    | `routeMeta({ noSupportAccess: true })`, `authenticatedOnly()`                                                                                       |
| GET    | `/me/data-export/download-url` | U    | `routeMeta({ noSupportAccess: true })`, `authenticatedOnly()`                                                                                       |

`noSupportAccess` on a user-level route: a support hand-off session (`session.supportGrantId` set) gets `403 SUPPORT_ROUTE_FORBIDDEN`
(checked by the resident routes themselves, because no society middleware runs there).

## 2. RESPONSE CONTRACT (exact JSON the FE uses)

Money is always integer paise; times ISO-8601 UTC strings; dates `YYYY-MM-DD`.

### 2.1 GET `/me/home?unitId=&cards=&touch=`

Query: `unitId` positive int (must be in `ctx.unitIds`, else `404 UNIT_NOT_FOUND`; omitted → BR-25-8 default); `cards` comma list of card
keys (unknown or repeated → `400 VALIDATION_FAILED`; default all); `touch` `0|1` (1 sets `lastHomeSeenAt`).

```jsonc
{ "unitId": 51 /* null when the caller has no unit */, "generatedAt": "ISO",
  "cards": { "<cardKey>": { "status": "OK" | "EMPTY" | "HIDDEN" | "ERROR", ... } } }
```

`cards` contains exactly the requested cards **plus `layout` always**. Card envelope:

| status   | extra fields                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------- |
| `OK`     | the card fields below                                                                              |
| `EMPTY`  | the card fields below with empty arrays / zero counts (permission and feature on, nothing to show) |
| `HIDDEN` | `reason`: `NO_PERMISSION` \| `NOT_IN_PLAN` \| `SETTING_OFF` \| `NOT_APPLICABLE` (no other field)   |
| `ERROR`  | `code`: `UPSTREAM_TIMEOUT` (800 ms) \| `UPSTREAM_ERROR` (no other field)                           |

Card registry (keys and default `cardOrder`): `header`, `dues`, `visitors`, `snapshot`, `issues`, `notices`, `actions`, `upcoming`,
`dailyHelp`, `tips`, `committee`, plus `layout` (always returned, never in `cardOrder`).

| Card        | Fields when OK / EMPTY                                                                                                                                                                                                                                                                                  | HIDDEN when                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `header`    | `greetingName`, `unitLabel` (null without unit), `relation` (`OWNER`\|`TENANT`\|`FAMILY`\|null; module 03 maps CO_OWNER to OWNER and CARETAKER to FAMILY), `unreadNotifications`, `pendingVisitorApprovals`, `activeEmergency` (`{ id, type, title }` or null), `activeSos` (`{ id, status }` or null)  | never (always OK)                                                                                                                                                                                |
| `dues`      | `outstandingPaise`, `overduePaise`, `nextDueDate`, `openInvoiceCount`, `advanceBalancePaise`, `optionalCollections[]` (≤3: `id`, `title`, `suggestedPaise`), `rebateNote` (string or null), `gatewayReady`, `payEnabled`                                                                                | `NO_PERMISSION` (no `resident.dues.view`), `NOT_APPLICABLE` (no unit, or the relation sees no invoices of the unit, BR-11-61)                                                                    |
| `snapshot`  | `balance` (`{ level, totalPaise, inBankPaise, clearingPaise, cashPaise, changedAt }` or null), `collections[]` (≤2: `id`, `title`, `collectedPaise`, `targetPaise`, `pct`, `contributorFlats`, `totalFlats`, `myStatus` `PAID`\|`PART_PAID`\|`NOT_PAID`\|`NONE`), `buildingIssuesOpen` (number or null) | `NO_PERMISSION` (neither `resident.finances.view` nor `resident.dues.view`), `NOT_IN_PLAN` (snapshot key off AND balance not shown), `SETTING_OFF` (balance off by setting and snapshot key off) |
| `visitors`  | `pending[]` (≤5: `entryId`, `name`, `purpose`, `gateName`, `expiresAt`, `hasPhoto`), `today[]` (≤10: `entryId`, `name`, `status`), `parcelsAtGate`                                                                                                                                                      | `NO_PERMISSION` (no `resident.visitors.view`), `NOT_IN_PLAN` (neither `visitor.walk_in_with_resident_approval` nor `visitor.pre_approved_invites`), `NOT_APPLICABLE` (no unit)                   |
| `notices`   | `items[]` (≤3: `id`, `title`, `category`, `isImportant`, `ackRequired`, `isRead`, `publishedAt`), `unreadCount`, `pinned` (first pinned id or null)                                                                                                                                                     | `NO_PERMISSION`                                                                                                                                                                                  |
| `issues`    | `building[]` (≤3: `ticketId`, `title`, `status`, `priority`, `reportedAt`), `myOpenTickets`                                                                                                                                                                                                             | `NO_PERMISSION` (no `resident.helpdesk.view`), `NOT_APPLICABLE` (no unit)                                                                                                                        |
| `upcoming`  | `items[]` (≤4 by `startsAt`: `type` `BOOKING`\|`EVENT`\|`MEETING`, `id`, `title`, `startsAt`, `status`)                                                                                                                                                                                                 | `NO_PERMISSION` / `NOT_IN_PLAN` when no source is available (EVENT never: module 26 not built)                                                                                                   |
| `dailyHelp` | `items[]` (`linkId`, `name`, `helpType`, `todayState`)                                                                                                                                                                                                                                                  | `NO_PERMISSION` (no `resident.household.view`), `NOT_IN_PLAN` (`staff.multi_flat_help_linking` off), `NOT_APPLICABLE` (no unit)                                                                  |
| `actions`   | `openPolls`, `openSurveys`, `ackRequiredNotices`, `myRequestsWaiting`                                                                                                                                                                                                                                   | `NO_PERMISSION` (neither `resident.polls.view` nor `resident.notices.view` nor `resident.requests.view`)                                                                                         |
| `tips`      | `items[]` (`key`, `titleKey`, `deepLink`)                                                                                                                                                                                                                                                               | `NOT_APPLICABLE` once `onboardingCompletedAt` is set                                                                                                                                             |
| `committee` | `pendingApprovals`, `adminAppUrl`                                                                                                                                                                                                                                                                       | `NO_PERMISSION` (no `approvals.inbox.view`), `NOT_IN_PLAN` (`approvals.unified_inbox` off)                                                                                                       |
| `layout`    | `simpleMode`, `cardOrder[]`, `hiddenCards[]`, `quickActions[]` (resolved against defaults and the caller's features; actions the caller may not use removed)                                                                                                                                            | never                                                                                                                                                                                            |

An EMPTY card is one whose lists are empty and counts are zero (for example `upcoming` with no item, `visitors` with no pending, today or
parcel). `dues` is EMPTY when `outstandingPaise = 0` and there are no optional collections. `header`, `layout` are always OK.

Quick action keys: `PAY`, `INVITE_GUEST`, `RAISE_COMPLAINT`, `REPORT_BUILDING_ISSUE`, `BOOK_AMENITY`, `NOTICES`, `DAILY_HELP`, `GATE_PASS`,
`RECEIPTS`, `STATEMENT`, `POLLS`, `DOCUMENTS`, `PARKING`, `HOUSEHOLD`, `COMMITTEE`, `SOCIETY_FINANCES`. Each needs one `features.*` flag
of app-config: PAY `payments`\|`dues`, INVITE_GUEST and GATE_PASS `passes`, RAISE_COMPLAINT `helpdesk`, REPORT_BUILDING_ISSUE
`buildingIssues`, BOOK_AMENITY `amenities`, NOTICES `notices`, DAILY_HELP `domesticHelp`, RECEIPTS `receipts`, STATEMENT `statement`,
POLLS `polls`, DOCUMENTS `documents`, PARKING `vehicles`, HOUSEHOLD `household`, COMMITTEE `committee`, SOCIETY_FINANCES `finances`.

Tips (`key` → `titleKey` `tips.<key>.title`, `deepLink`): `addFamily` `/profile/home`, `addVehicle` `/profile/vehicles`, `installApp`
`/profile/install`, `gateAlerts` `/profile/notifications`, `emergencyProfile` `/help/emergency-profile`, `completeProfile`
`/profile/details`, `addPet` `/profile/pets`, `tryAmenity` `/community/amenities`, `setLanguage` `/profile/language`, `simpleMode`
`/profile/appearance`. Server shows a tip only when not dismissed and its fact is still true (8.4 tip rules); `tryAmenity`, `setLanguage`
and `simpleMode` are never auto-shown (they can only be dismissed).

### 2.2 GET `/me/app-config`

```jsonc
{ "client": { "minVersion": "2026.10.0", "latestVersion": "2026.10.3", "reloadRequired": false },
  "serverTime": "ISO",
  "society": { "id", "name", "city", "status", "timezone", "locale", "logoUrl" /* or null */, "contactPhone", "contactEmail",
               "officeHours": { "open": "09:00", "close": "18:00" }, "branding": null } /* or null without active society */,
  "units": [ { "unitId", "label", "relation" } ],            // BR-25-8 order
  "tabs": [ { "key": "HOME" | "PAY" | "VISITORS" | "HELP" | "COMMUNITY" | "PROFILE", "visible": boolean } ],
  "features": { "<featureKey>": boolean },                    // {} without society or when CLOSED
  "finance": { "visible": boolean, "level": "BALANCE" | "FULL" | null },
  "settings": { "allowPartialPayments", "allowAdvancePayments", "deliveryDefault", "groundFloorLabel", "areaDisplayUnit", "committeeVisible" },  // {} without society
  "i18n": { "uiLocales": ["en-IN","hi-IN","mr-IN","gu-IN"], "resolvedLocale": "en-IN" },
  "push": { "available": boolean, "vapidKeyPath": "/api/v1/public/push/vapid-public-key" },
  "emergencyNumbers": { "national": "112", "police": "100", "fire": "101", "ambulance": "102" },
  "limits": { "ticketPhotosMax": 5, "ticketPhotoMaxMb": 25, "visitorPassMaxEntries": 20 },
  "attention": [ { "societyId", "societyName", "unread", "pendingVisitors" } ],   // other ACTIVE memberships, max 10
  "banner": null | { "kind": "CLOSED" | "SUSPENDED", "textKey": "banner.closed" | "banner.suspended" } }
```

`features` keys (each true only when the owner entitlement is on AND the permission is held; same keys as the owner `/me/*` route):
`dues`, `payments`, `autopay`, `collections`, `receipts`, `advance`, `declaredTransfer`, `statement`, `deposits`, `waterUsage`,
`visitors`, `walkInApproval`, `passes`, `recurringPasses`, `deliveries`, `domesticHelp`, `guestParking`, `helpdesk`, `buildingIssues`,
`publicIssueBoard`, `qrTicketing`, `communityFeed`, `events`, `marketplace`, `groups`, `polls`, `elections`, `meetings`, `surveys`,
`notices`, `amenities`, `documents`, `certificates`, `ruleBook`, `directory`, `committee`, `finances`, `household`, `familyMembers`,
`pets`, `emergencyProfile`, `tenancies`, `moveRequests`, `renovationPermits`, `ownershipTransfer`, `vehicles`, `parkingWaitlist`,
`approvalRequests`, `sos`, `assistant`. (Added beyond the spec example: `groups`, `meetings`, `notices`, `ruleBook`, `approvalRequests`,
`sos`.) `communityFeed`, `events`, `marketplace`, `groups` and `assistant` are always `false` (modules 26 and 30 not built). The
exact permission/entitlement of each key is `FEATURES` in `resident.constants.ts`.

Tabs: no society → `HOME`, `PROFILE` only (both visible). CLOSED → `tabs: []`. Otherwise all six keys are listed with `visible` per 8.2.

### 2.3 GET / PATCH `/me/preferences`

```jsonc
{ "language": null | "en-IN" | "hi-IN" | "mr-IN" | "gu-IN", "effectiveLanguage": "en-IN",
  "themeMode": "SYSTEM" | "LIGHT" | "DARK", "textSize": "NORMAL" | "LARGE" | "XLARGE",
  "highContrast": false, "simpleMode": false,
  "defaultUnitBySociety": { "1": 51 },
  "homeLayout": { "cardOrder": null | string[], "hiddenCards": string[], "quickActions": null | string[] },
  "dismissedTips": string[], "lastSeenVersions": { "whatsNew": "2026.10" },
  "lastHomeSeenAt": null | "ISO", "onboardingCompletedAt": null | "ISO", "pushPromptSnoozedUntil": null | "ISO",
  "version": 6 }
```

PATCH body (strict): `version` (required) + at least one of `language`, `themeMode`, `textSize`, `highContrast`, `simpleMode`,
`defaultUnitBySociety` (`{ "<societyId>": unitId | null }`), `homeLayout` (`{ cardOrder?, hiddenCards?, quickActions? }`, each may be null
= reset), `dismissedTips` (adds), `removeTips` (removes), `lastSeenVersions`, `lastHomeSeenAt`, `onboardingCompletedAt`,
`pushPromptSnoozedUntil`. Response: the object above with the new `version`. Errors: `400 VALIDATION_FAILED`, `404 UNIT_NOT_FOUND`,
`409 STALE_VERSION`, `422 LOCALE_NOT_AVAILABLE`, `422 HOME_LAYOUT_INVALID`.

### 2.4 GET `/me/units`, PUT `/me/active-unit`

```jsonc
{ "defaultUnitId": 51 | null,
  "units": [ { "unitId", "label", "buildingName", "relation", "isDefault", "outstandingPaise" /* or null */, "overduePaise" /* or null */, "pendingVisitors" } ] }
```

PUT body `{ "unitId": 51 }` → `{ "defaultUnitId": 51 }`. Errors `400`, `404 UNIT_NOT_FOUND`, `423 SOCIETY_CLOSED`.

### 2.5 GET `/me/search?q=&types=&unitId=&limit=`

```jsonc
{ "q": "lift",
  "results": [ { "type": "INVOICE" | "NOTICE" | "TICKET" | "DOCUMENT" | "AMENITY", "id", "title", "subtitle" /* string or null */, "deepLink" } ],
  "skipped": [ "DOCUMENT" ] }
```

Deep links: INVOICE `/pay/invoices/:id`, NOTICE `/community/notices/:id`, TICKET `/help/tickets/:id` (BUILDING kind
`/help/issues/:id`), DOCUMENT `/community/documents?doc=:id`, AMENITY `/community/amenities/:id`. Results are grouped by type in the
order INVOICE, NOTICE, TICKET, DOCUMENT, AMENITY. Errors `400`, `403`, `404 UNIT_NOT_FOUND`, `423`, `429 RATE_LIMITED`.

### 2.6 Data export

POST `/me/data-export` (body `{}`, header `Idempotency-Key`) → `202`:
`{ "status": "QUEUED", "requestedAt": "ISO", "canRequestAfter": "ISO" }`.

GET `/me/data-export` → `200`:
`{ "status": "NONE"|"QUEUED"|"RUNNING"|"READY"|"FAILED"|"EXPIRED", "requestedAt", "readyAt", "expiresAt", "canRequestAfter", "sizeBytes", "error" }`
(all null except `status` when NONE; `canRequestAfter` null when a request is allowed now).

GET `/me/data-export/download-url` → `200`: `{ "url", "expiresAt", "fileName": "societyapp-my-data-YYYY-MM-DD.zip", "sizeBytes" }`.

Realtime: `resident.export.updated` `{ status }` on room `user:<userId>` on every status change.

Zip content (8.11): `README.txt`, `profile.json`, `memberships.json`, `household.json`, `payments.json`, `invoices.json`, `tickets.json`,
`visitors.json` (per society `{ visits: [], passes: [] }`; passes of the caller's units without code, QR token or mobile, `createdByMe`),
`bookings.json`, `notifications.json`, `preferences.json`, `activity.json`. Society sections are keyed by society id. README.txt points to
Profile › Privacy › Delete my account.

## 3. Error codes

`400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `401 REAUTH_REQUIRED`, `403 PERMISSION_DENIED`, `403 SOCIETY_NOT_SELECTED`,
`403 SUPPORT_ROUTE_FORBIDDEN` (support session on an export route), `402 FEATURE_NOT_IN_PLAN` (`/me/home` when
`reports.resident_dashboard_card` is off), `404 UNIT_NOT_FOUND`, `404 EXPORT_NOT_FOUND`, `409 STALE_VERSION`, `409 EXPORT_IN_PROGRESS`,
`409 EXPORT_NOT_READY`, `409 IDEMPOTENCY_KEY_REUSED`, `422 LOCALE_NOT_AVAILABLE`, `422 HOME_LAYOUT_INVALID`, `423 SOCIETY_CLOSED`,
`429 RATE_LIMITED`. Card-level only: `UPSTREAM_TIMEOUT`, `UPSTREAM_ERROR`.

## 4. Deviations from the spec

1. **No Redis cache for `/me/home`** (spec 8.1 "cached 5 s"): every call computes the cards; the 800 ms per-card budget bounds latency.
   `app-config.attention` is not cached either. Can be added later behind the same function without contract change.
2. **Module 26 is not built:** `features.communityFeed/events/marketplace/groups` are false, `upcoming` never has `EVENT` items.
   Module 30 not built: `features.assistant` false.
3. `snapshot.buildingIssuesOpen` is an added field (the spec says "plus the building issues count" without naming it).
4. Search: module 11 and 15 `/me/*` lists have no text filter, so INVOICE and TICKET search read the caller's own list through the
   owner module (latest 100 rows) and match `invoiceNo`/`periodLabel` and `title`/`ticketNo` in memory. AMENITY matches the name in memory.
5. `actions.myRequestsWaiting` = module 14 `submittedOpen` (own PENDING + CHANGES_REQUESTED requests).
6. Templates `resident.data_export_ready` / `resident.data_export_failed` were already registered by module 16
   (`communication.templates.defs.ts`, scope USER, TRANSACTIONAL, SMS allowed); module 25 only sends them.
7. Export/purge registry: `resident_preferences` has no `societyId`, so no `registerExportProvider` / `registerPurgeHandler` (spec 13);
   the row is removed by `residentApp.onUserAnonymised`.
8. `dataExportFileId` has no foreign key: there is no `files` table yet (module 01 files are the placeholder store of `societies.ports`).
9. BR-25-32 cap of 20 entries in `defaultUnitBySociety`: JSON key order is not kept by MySQL, so the entries dropped first are the
   societies the user is no longer an active member of, then the lowest society ids; the society just written is always kept.
10. `society.logoUrl` is `/api/v1/dev/files/<id>` (placeholder file store), null when there is no logo.
11. Tips `tryAmenity`, `setLanguage`, `simpleMode` are valid keys (can be dismissed) but are never shown automatically (no data rule in
    the spec); `rebateNote` is always null (module 11 has no rebate read); the export has the latest 100 invoices and no ticket comments.
12. Additive change to module 17: `gate.public.visitorEntries.countWaitingForUnits(societyId, unitIds)` (grouped count of WAITING
    entries per unit) for `header.pendingVisitorApprovals`, `/me/units[].pendingVisitors` and `app-config.attention`.
13. The export job carries a `runId` (job id `resident-export:<userId>:<runId>`) so a request right after a failure never collides with
    the failed job's id or retry counter; the 3-attempt limit is counted per run in kv (the queue driver may retry more, extra runs
    are no-ops once the row is FAILED).
14. `/me/app-config` (and `/subscription/entitlements`) send `Cache-Control: private, no-cache` with an ETag, not spec 8.2's
    `max-age=60`: the URL is the same for every user and society, so a cached copy survived an invitation accept, a society switch
    or a sign-in as another user in the same browser. Revalidation returns 304 when nothing changed.

## 5. Notification deep links used by modules 11–24 (section 11.14 check)

See section 9.

## 9. Deep links in BE notification templates (modules 11–24) and their resident path in the spec map 11.1

Paths marked * are not spelled out in the spec map; the FE route map decides the final path.

No deep link of another module was changed. Modules 11–15 and 22 use legacy `lib/notify` templates without `deepLink`; modules 23
and 24 pass `{{link}}` built in code. The FE resident app must keep a redirect from every old resident path below to its new place.

| Template keys                                                                                                                                                                                                      | BE `deepLink` today                                               | Audience       | Resident path (spec 11.1)                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------- |
| `communication.notice_*`, `communication.utility_*`                                                                                                                                                                | `/notices/{{noticeId}}`                                           | resident       | `/community/notices/:id`                                                        |
| `communication.survey_*`                                                                                                                                                                                           | `/surveys/{{surveyId}}`                                           | resident       | `/community/surveys/:id`                                                        |
| `communication.emergency_*`                                                                                                                                                                                        | `/resident/emergency-alert?id={{broadcastId}}`                    | resident       | `/emergency/:id`                                                                |
| `communication.push_test`                                                                                                                                                                                          | `/settings/notifications`                                         | both           | `/profile/notifications`                                                        |
| `gate.visitor_approval_request`, `visitor_decided/cancelled/entered/missed/overstay`                                                                                                                               | `/visitors/{{entryId}}`                                           | resident       | `/visitors/approval/:id` (`/visitors/:id` on admin)                             |
| `gate.delivery_received/collected/reminder/returned`                                                                                                                                                               | `/deliveries`                                                     | resident       | `/visitors/deliveries`                                                          |
| `gate.sos_acknowledged`                                                                                                                                                                                            | `/sos/{{sosId}}`                                                  | resident       | `/help/sos/:id`                                                                 |
| `gate.sos_raised/escalated/resolved`, `incident_reported`, `blacklist_hit`, `delivery_aged`, `device_offline`, `patrol_*`, `shift_missed`, `sync_conflicts`                                                        | `/security/...`, `/visitors?tab=...`                              | admin / guard  | not a resident path                                                             |
| `amenities.booking_*`, `damage_*`, `late_payment`, `waitlist_offer`                                                                                                                                                | `/amenities/bookings/{{bookingId}}`                               | resident       | `/community/bookings/:id`                                                       |
| `parking.*` resident keys (allotment_created/ended, vehicle_verified/rejected/blocked, document__, guest__, violation_owner/update, waitlist_offer*, sticker_renewal_due, repeat_offender_warning, blocking_alert) | `/me/parking`                                                     | resident       | `/profile/parking`                                                              |
| `parking.lottery_result`                                                                                                                                                                                           | `/me/parking/draws/{{drawKey}}`                                   | resident       | `/profile/parking/draws/:key` *                                                 |
| `parking.vehicle_pending/removed`, `allotment_conflict`, `charge_failed`, `ev_reading_missing`, `lottery_pending`, `violation_escalated`, `unknown_vehicle`, `violation_unidentified`                              | `/parking/...`, `/gate/parking/violations`                        | admin / guard  | not a resident path; bell item `app` = `ADMIN` / `GATE`                         |
| `staff.help_*` (resident keys), `review_hidden`, `verification_rejected`                                                                                                                                           | `/me/daily-help`                                                  | resident       | `/visitors/help`                                                                |
| `staff.*` admin keys, `roster_published`, `shift_changed`, `leave_decided`                                                                                                                                         | `/staff?tab=...`, `/work/...`                                     | admin / staff  | not a resident path                                                             |
| `vendors.*`                                                                                                                                                                                                        | `/vendors/...`, `/work...`                                        | admin / vendor | not a resident path                                                             |
| `certificates.*` (resident: issued, fee_due, rejected, revoked, expired)                                                                                                                                           | `{{link}}` = `/me/certificates/:id`                               | resident       | `/community/documents/certificates/:id` *                                       |
| `rules.*` (resident: fine_levied, show_cause_notice, warning_issued, hearing_scheduled, appeal_decided, published)                                                                                                 | `{{link}}` = `/me/violations/:id`                                 | resident       | `/profile/violations/:id` *                                                     |
| governance (polls, elections, meetings; legacy keys)                                                                                                                                                               | `link` = `/me/polls/:id`, `/me/elections/:id`, `/me/meetings/:id` | resident       | `/community/polls/:id`, `/community/elections/:id`, `/community/meetings/:id` * |
| `reports.*`, `documents.*`, `registers.*`, `compliance.*`                                                                                                                                                          | `{{link}}` admin paths                                            | admin          | not a resident path                                                             |
| `resident.data_export_ready/failed` (module 25)                                                                                                                                                                    | `/profile/privacy`                                                | resident       | `/profile/privacy` (absolute `my.` URL in `data.link`)                          |
