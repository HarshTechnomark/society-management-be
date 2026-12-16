# Module 27: Guard Console (backend, folder `gate-console`)

Spec: `Society_Management_Build_Modules/Markdown_for_AI/27_Guard_Console.md`. Module 17 (`src/modules/gate`) owns every other gate route,
`gateEvents.apply`, devices, shifts and the `sa_gate_device` cookie; read its README first. This file is the contract the FE engine (27.3), the
FE screens (27.2, 27.4, 27.7) and later parts work from. Where the spec is loose, the decision is written in section 7 and wins.

Contents: 1 files · 2 endpoints · 3 RESPONSE CONTRACT · 4 error codes · 5 notifications, realtime, audit, jobs · 6 lane B · 7 decisions ·
8 tests.

Status: **27.1 offline sync backend: done** (branch `tmp/27-be`).

## 1. Files

| File                                                       | What it gives                                                                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrations/20261230000100-create-offline-sync-batches.js` | table `offline_sync_batches` (7.1) with every CHECK, index and FK of the spec, plus `ck_osb_status`, `ck_osb_attempts`, `ix_osb_user`                             |
| `src/models/offline-sync-batch.model.ts`                   | `OfflineSyncBatch`, `SyncResultSummaryItem`, `SYNC_BATCH_STATUSES`, `BATCH_ITEM_STATUSES`; associations in `models/index.ts` (GuardDevice, sender User, Society)  |
| `gate-console.constants.ts`                                | `PERM`, `ENT`, `EVENT_RULES` (8.9 table A), `FEATURE_FLAGS` (8.5), `SETTING`, `PLATFORM_SETTING`, `LIMITS`, `ERR`, `AUDIT`, `RT`, `NOTIFY`, `JOBS`, `PURGE_ORDER` |
| `gate-console.validation.ts`                               | strict Zod: `batchBody`, `batchEvent`, `historyQuery`, `adminListQuery`, `idParam`; `UUID_V4`, `APP_VERSION`                                                      |
| `gate-console.batch.service.ts`                            | `receiveBatch(ctx, device, body)` (BR-27-35 to 41), `requestHash(events)`, `assertSeqOrder`, `batchStatus`, `sweepStaleBatches`                                   |
| `gate-console.service.ts`                                  | `consoleConfig` (8.5), `deviceHistory` (8.6), `adminList` (8.7), `adminDetail` (8.8)                                                                              |
| `gate-console.routes.ts`                                   | the five routes, mounted in `app.ts`                                                                                                                              |
| `gate-console.jobs.ts`                                     | `gate:sync-batch-purge`, `gate:sync-stale-sweep` (queue `gate`)                                                                                                   |
| `gate-console.export.ts`                                   | module 05 export provider and purge handler `gate-sync` (order 141)                                                                                               |
| `gate-console.notify.templates.ts`                         | `gate.sync_rejected`, `gate.device_clock_wrong` in en, hi, mr, gu (module key `27`)                                                                               |
| `gate-console.seed.ts`                                     | 3 sample batches on the Sky Heights "Main Gate tablet" (seeder `sync-batches` in `seeders/gate.ts`)                                                               |
| `gate-console.register.ts`                                 | `registerGateConsole()`, called from `src/register-modules.ts` (server, worker and seed)                                                                          |

Settings added elsewhere: module 08 namespace `console` (view `security.guards.view`, edit `security.guards.edit`):
`console.idleLockSeconds` INT 120 (30–900), `console.offlineMaxHours` INT 72 (12–72), `console.requireFullscreen` BOOL true,
`console.emergencyContacts` JSON `[]` (0–8 items `{ label: 2–40 chars, number: ^[0-9]{3,12}$ }`). Module 07 platform settings
`gate.minAppVersion` and `gate.latestAppVersion` (STRING `^\d+\.\d+\.\d+$`, default `1.0.0`, category GENERAL).

## 2. Endpoints (8.1)

All under `/api/v1`. Gate routes need a GATE session **and** the paired-device cookie (module 17 `gateDevice()`; the cookie path is `/api/v1/gate`).
Order on a gate route: `routeMeta` → society → permission (403) → device (401) → entitlement (402) → [rate limit, body size] → validation (400).

| Method | Path                         | Permission                            | Entitlement                                 | Notes                                                                                                   |
| ------ | ---------------------------- | ------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| POST   | `/gate/sync/batch`           | `gate.visitors.view` + per item (8.9) | `visitor.offline_capable_guard_web_console` | suspended allow-list; no `Idempotency-Key` (the `clientBatchId` is the key); 30 calls / minute / device |
| GET    | `/gate/sync/batches`         | `gate.visitors.view`                  | same, read mode                             | this device, last 7 days                                                                                |
| GET    | `/gate/console/config`       | `gate.visitors.view`                  | none                                        | no query parameters (unknown ones are 400)                                                              |
| GET    | `/security/sync-batches`     | `security.guards.view`                | same, read mode                             | admin session                                                                                           |
| GET    | `/security/sync-batches/:id` | `security.guards.view`                | same, read mode                             | admin session                                                                                           |

## 3. RESPONSE CONTRACT

Every answer uses the module 01 envelope `{ success, message, data }` (lists add top-level `pagination { page, limit, total, totalPages }`).
Times are ISO 8601 UTC strings with milliseconds.

### 3.1 `POST /gate/sync/batch` request (the FE engine sends exactly this)

```json
{
  "clientBatchId": "7d1f5b0e-52c4-4a9e-8f2a-3b6c9d1e0a44",
  "schemaVersion": 1,
  "appVersion": "1.4.0",
  "deviceSentAt": "2026-11-05T09:42:10.120Z",
  "clockOffsetMs": -4200,
  "recoveredFromQuarantine": false,
  "events": [
    {
      "seq": 101,
      "clientEventId": "6f9c2a1e-3b1d-4c55-9a8e-1d2f3a4b5c6d",
      "type": "VISITOR_ENTRY_CREATE",
      "deviceRecordedAt": "2026-11-05T09:12:03.000Z",
      "payload": {
        "visitorType": "GUEST",
        "name": "Rakesh Kumar",
        "mobile": "9812345678",
        "unitIds": [412],
        "admitMode": "PHONE_APPROVED",
        "decidedByName": "Riya Shah"
      }
    },
    {
      "seq": 102,
      "clientEventId": "0b7e5d2c-8a41-4f0e-b6d3-7c9a1e2f3b4a",
      "type": "VISITOR_ENTRY_EXIT",
      "deviceRecordedAt": "2026-11-05T09:30:41.000Z",
      "targetClientEventId": "6f9c2a1e-3b1d-4c55-9a8e-1d2f3a4b5c6d",
      "payload": {}
    }
  ]
}
```

| Field                          | Rule (400 `VALIDATION_FAILED` unless noted; strict: unknown keys are 400; no batch row is created)                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientBatchId`                | lowercase UUID v4 `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; reuse it on every retry                                                                        |
| `schemaVersion`                | exactly `1`                                                                                                                                                                               |
| `appVersion`                   | `^\d+\.\d+\.\d+$`, at most 20 chars                                                                                                                                                       |
| `deviceSentAt`                 | ISO UTC **with exactly 3 fraction digits** (`toISOString()`), not more than 5 minutes ahead of server time                                                                                |
| `clockOffsetMs`                | integer −86,400,000 … 86,400,000                                                                                                                                                          |
| `recoveredFromQuarantine`      | optional boolean, default `false`                                                                                                                                                         |
| `events`                       | 1–50 items; whole body (as JSON) at most 512 KB                                                                                                                                           |
| `events[].seq`                 | integer 1 … 4,294,967,295, strictly increasing in the array → else **422 `BATCH_ORDER_INVALID`**                                                                                          |
| `events[].clientEventId`       | lowercase UUID v4, distinct within the batch                                                                                                                                              |
| `events[].type`                | one of the 16 `GateEventType`s (lane B items are NOT accepted here, section 6)                                                                                                            |
| `events[].deviceRecordedAt`    | ISO UTC (`Z`), not more than 5 minutes in the future                                                                                                                                      |
| `events[].recordedByUserId`    | optional; relief attribution (BR-27-37); absent or equal to the session user = the session user                                                                                           |
| `events[].targetId`            | optional server id the action acts on (entry, delivery, SOS, key entry)                                                                                                                   |
| `events[].targetClientEventId` | optional `clientEventId` of a create in this or an earlier batch of this device                                                                                                           |
| `events[].payload`             | object, at most 16 KB; exactly the body of module 17's online route (validated by its Zod schema inside `gateEvents.apply`; module 17 adds `clientEventId` and `deviceRecordedAt` itself) |

`requestHash` (server side) = SHA-256 of the canonical JSON of the events (`seq`, `clientEventId`, `type`, `deviceRecordedAt`, `recordedByUserId`,
`targetId`, `targetClientEventId`, `payload` with sorted keys). `deviceSentAt`, `clockOffsetMs`, `appVersion` and `recoveredFromQuarantine` are not
hashed, so a retry may refresh them.

### 3.2 `POST /gate/sync/batch` response `200` (also for a repeat, with `duplicate: true`)

```json
{
  "success": true,
  "message": "Batch processed",
  "data": {
    "batchId": 318,
    "clientBatchId": "7d1f5b0e-52c4-4a9e-8f2a-3b6c9d1e0a44",
    "status": "PARTIAL",
    "duplicate": false,
    "attemptCount": 1,
    "counts": { "applied": 1, "duplicate": 0, "conflict": 0, "rejected": 1 },
    "results": [
      {
        "i": 0,
        "clientEventId": "6f9c2a1e-3b1d-4c55-9a8e-1d2f3a4b5c6d",
        "status": "APPLIED",
        "entityType": "visitor_entry",
        "entityId": 9031,
        "code": null,
        "message": null
      },
      {
        "i": 1,
        "clientEventId": "0b7e5d2c-8a41-4f0e-b6d3-7c9a1e2f3b4a",
        "status": "REJECTED",
        "entityType": "visitor_entry",
        "entityId": null,
        "code": "INVALID_STATE",
        "message": "…"
      }
    ],
    "serverTime": "2026-11-05T09:42:10.480Z"
  }
}
```

- `status` (batch): `COMPLETED` (no REJECTED item) · `PARTIAL` (≥ 1 REJECTED and ≥ 1 other) · `FAILED` (every item REJECTED). A
  `PROCESSING` batch is never returned in `200`.
- `results[]`: exactly one per event, in array order; `i` = index in `events`. Item `status`: `APPLIED`, `DUPLICATE` (already applied earlier;
  treat as APPLIED and keep `entityId`), `CONFLICT` (applied with a conflict, `code` set, for example `EXIT_DUPLICATE`, `PASS_OVERUSED`,
  `PASS_CANCELLED`, `CLOCK_SKEW` is NOT an item code), `REJECTED` (`code` set, `entityId` null).
- `entityType`: `visitor_entry`, `delivery`, `patrol_scan`, `security_incident`, `sos_alert`, `key_register_entry` (module 17 `ENTITY`); `null` on
  items rejected by this module's own checks (`ACTOR_NOT_ALLOWED`, `PERMISSION_DENIED`, `FEATURE_NOT_IN_PLAN`, `TARGET_REJECTED`).
- `code`/`message`: `message` is short English for support only; show your own text from `code`. On a `duplicate: true` repeat the stored
  results come back with `message: null` (the table keeps codes only).
- `counts` always sums to the number of events of the batch. `serverTime` may be used as a clock sample.
- Per-item problems are never HTTP errors. An unexpected server error during the loop answers **500** (the batch is stored `FAILED`; re-send the
  same batch, items already applied answer `DUPLICATE`).

### 3.3 `GET /gate/console/config` response `200`

```json
{
  "success": true,
  "message": "OK",
  "data": {
    "serverTime": "2026-11-05T09:42:10.480Z",
    "society": { "id": 2, "name": "Sky Heights CHS", "timezone": "Asia/Kolkata", "status": "ACTIVE" },
    "device": { "id": 14, "name": "Main Gate tablet", "gateNodeId": 77, "gateName": "Main Gate" },
    "settings": {
      "idleLockSeconds": 120,
      "offlineMaxHours": 72,
      "requireFullscreen": true,
      "emergencyContacts": [{ "label": "Society office", "number": "02012345678" }]
    },
    "features": {
      "offlineConsole": true,
      "walkIn": true,
      "preApproved": true,
      "parcelRoom": true,
      "blacklist": true,
      "handover": true,
      "patrol": false,
      "incidents": true,
      "keysAndCards": true,
      "dashboard": true,
      "vehicleLookup": true,
      "guestParking": true,
      "parkingFines": true,
      "staffEntry": true,
      "amenityCheckIn": true,
      "moves": true,
      "renovations": true,
      "buildingIssues": true,
      "sos": true
    },
    "permissions": ["gate.deliveries.create", "gate.deliveries.edit", "gate.visitors.view", "…"],
    "limits": { "outboxEvents": 2000, "mediaFiles": 300, "mediaMegabytes": 60, "batchEvents": 50 },
    "app": { "minAppVersion": "1.0.0", "latestAppVersion": "1.4.0" }
  }
}
```

- `society.status` is `ACTIVE`, `TRIAL`, `PAST_DUE` or `SUSPENDED` (show the "Society suspended" banner for SUSPENDED; CLOSED never reaches here: 423).
- `device.gateNodeId`/`gateName` are `null` for a patrol phone without a gate.
- `features` (19 flags, always all present): `offlineConsole` = `visitor.offline_capable_guard_web_console` (false → online-only console, the
  batch route answers 402); `walkIn` = `visitor.walk_in_with_resident_approval`; `preApproved` = `visitor.pre_approved_invites`;
  `parcelRoom` = `visitor.leave_at_gate_parcel_room`; `blacklist` = `visitor.blacklist_watchlist`; `handover` = `visitor.shift_handover_log`;
  `patrol` = `visitor.guard_patrolling_with_qr_checkpoints` (Premium); `incidents` = `visitor.incident_reports`; `keysAndCards` =
  `visitor.access_cards_and_key_register`; `dashboard` = `visitor.gate_dashboard`; `vehicleLookup` = `parking.guard_vehicle_lookup`;
  `guestParking` = `parking.visitor_parking`; `parkingFines` = `parking.parking_fines`; `staffEntry` = `staff.gate_entry_and_exit_for_help`;
  `amenityCheckIn` = `amenities.qr_check_in`; `moves` = `residents.move_in_workflow` OR `residents.move_out_workflow`; `renovations` =
  `residents.renovation_permits`; `buildingIssues` and `sos` are always `true`.
- `permissions` (D6): the caller's `gate.*` permission keys, sorted. Hide a tile when its permission is missing.
- Call it at start, after every shift login and every 10 minutes online. Errors: 401 `UNAUTHENTICATED` / `DEVICE_NOT_PAIRED` /
  `DEVICE_REVOKED`, 403 `PERMISSION_DENIED`, 423 `SOCIETY_CLOSED`.

### 3.4 `GET /gate/sync/batches` (device history, 8.6)

Query: `status?` (`PROCESSING|COMPLETED|PARTIAL|FAILED`), `page` ≥ 1 (default 1), `limit` 1–50 (default 20). Rows of the calling device
received in the last 7 days, `receivedAt` descending.

```json
{
  "success": true,
  "message": "OK",
  "data": [
    {
      "id": 318,
      "clientBatchId": "7d1f5b0e-…",
      "status": "PARTIAL",
      "eventCount": 3,
      "appliedCount": 1,
      "duplicateCount": 0,
      "conflictCount": 1,
      "rejectedCount": 1,
      "receivedAt": "2026-11-05T09:42:10.120Z",
      "completedAt": "2026-11-05T09:42:10.480Z"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

### 3.5 `GET /security/sync-batches` (admin list, 8.7)

Query: `deviceId?`, `status?`, `from?`/`to?` (`YYYY-MM-DD`, society time IST, inclusive days; `to` ≥ `from`; at most 90 days),
`hasRejected?` (`true|false`), `page` (default 1), `limit` 1–100 (default 20), `sortBy` `receivedAt` (default) | `eventCount` | `rejectedCount`,
`sortOrder` `asc` | `desc` (default). Another society's `deviceId` gives an empty list (never 404).

```json
{
  "success": true,
  "message": "OK",
  "data": {
    "items": [
      {
        "id": 318,
        "deviceId": 14,
        "deviceName": "Main Gate tablet",
        "clientBatchId": "7d1f5b0e-…",
        "status": "PARTIAL",
        "attemptCount": 1,
        "appVersion": "1.4.0",
        "eventCount": 3,
        "appliedCount": 1,
        "duplicateCount": 0,
        "conflictCount": 1,
        "rejectedCount": 1,
        "oldestEventAt": "…",
        "newestEventAt": "…",
        "receivedAt": "…",
        "completedAt": "…",
        "recoveredFromQuarantine": false,
        "senderName": "Pradeep Singh"
      }
    ],
    "summary": { "batches": 1, "events": 3, "rejected": 1, "conflicts": 1, "oldestPendingAgeHours": null }
  },
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

`summary` covers every row of the filter (not only the page). `oldestPendingAgeHours` (D8): hours (1 decimal) since the oldest
`oldestEventAt` among the filtered `PROCESSING` or `FAILED` batches, `null` when there is none.

### 3.6 `GET /security/sync-batches/:id` (8.8)

The 3.5 item plus `schemaVersion`, `firstSeq`, `lastSeq`, `deviceSentAt`, `clockOffsetMs`, `processingStartedAt` and `resultSummary`
(array of `{ i, clientEventId, type, status, entityType, entityId, code }`; `[]` while processing). Never a payload, name of a visitor, mobile or
pass code. Unknown id or another society's batch: `404 NOT_FOUND`.

## 4. Error codes (section 12)

| HTTP | Code                     | Route / when                                                                            | Console behaviour (BR-27-29)    |
| ---- | ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------- |
| 400  | `VALIDATION_FAILED`      | envelope rules 3.1 (no row); `errors[]` has `field` paths like `events.3.clientEventId` | split into single-event batches |
| 401  | `UNAUTHENTICATED`        | no GATE session                                                                         | refresh, else pause             |
| 401  | `DEVICE_NOT_PAIRED`      | no / unknown cookie, or a device of another society                                     | pause, Not Paired screen        |
| 401  | `DEVICE_REVOKED`         | device revoked                                                                          | pause, wipe and quarantine      |
| 402  | `FEATURE_NOT_IN_PLAN`    | plan lacks `visitor.offline_capable_guard_web_console`                                  | pause (data kept)               |
| 403  | `PERMISSION_DENIED`      | caller lacks `gate.visitors.view` / `security.guards.view`                              |                                 |
| 404  | `NOT_FOUND`              | admin detail of an unknown or foreign batch                                             |                                 |
| 409  | `BATCH_PAYLOAD_MISMATCH` | same `clientBatchId` with another `requestHash` (or sent by another device)             | failure queue, never retry      |
| 409  | `BATCH_IN_PROGRESS`      | same batch PROCESSING and started less than 60 s ago                                    | retry after 5 s                 |
| 422  | `BATCH_ORDER_INVALID`    | `seq` not strictly increasing                                                           | programming error, never retry  |
| 423  | `SOCIETY_CLOSED`         | society closed (SUSPENDED is processed, BR-27-40)                                       | pause, wipe like revoked        |
| 429  | `RATE_LIMITED`           | more than 30 batch calls a minute from one device (`Retry-After`)                       | backoff                         |

Item codes created here (inside `results[]`, status `REJECTED`): `ACTOR_NOT_ALLOWED`, `PERMISSION_DENIED`, `FEATURE_NOT_IN_PLAN`,
`TARGET_REJECTED`. Every other item code comes unchanged from module 17 or the owning module (`OFFLINE_EVENT_TOO_OLD`,
`OFFLINE_APPROVAL_NOT_POSSIBLE`, `PASS_EXPIRED`, `PASS_OVERUSED`, `PASS_CANCELLED`, `PASS_INVALID`, `VISITOR_BLACKLISTED`,
`VISITOR_ALREADY_DECIDED`, `INVALID_STATE`, `EXIT_DUPLICATE`, `UNIT_NOT_FOUND`, `VISITOR_ENTRY_NOT_FOUND`, `DELIVERY_NOT_FOUND`,
`DELIVERY_CODE_INVALID`, `ROUND_CLOSED`, `CLIENT_EVENT_CONFLICT`, `VALIDATION_FAILED` (payload rejected by the module 17 schema), …).

## 5. Notifications, realtime, audit, jobs

- Audit `gate.sync_batch.received` (entity `offline_sync_batch`, actor = session user, `after` `{ status, attemptCount, eventCount,
appliedCount, duplicateCount, conflictCount, rejectedCount }`): every first receipt and every re-run, in the transaction that writes the
  counts. A duplicate repeat writes nothing. Rows written by `gateEvents.apply` are audited by module 17 (actor = the recording guard,
  `after.relayedBy` = session user for relief items).
- Realtime after commit: `gate.sync.completed` to `society:<id>:admin` with `{ batchId, deviceId, status, eventCount, rejectedCount,
conflictCount }` (admin screens only).
- Notifications after commit, to holders of `security.guards.edit`:
  - `gate.sync_rejected` (in-app + push, dedupe `sync:<batchId>`) when `rejectedCount > 0`; data `{ batchId, deviceName, rejectedCount, codes }`
    (`codes` = first three distinct codes, comma separated); deep link `/security?tab=sync&batchId=<id>` (the 27.7 admin screen must open it);
  - `gate.device_clock_wrong` (in-app, dedupe `clock:<deviceId>:<IST date>`) when `|clockOffsetMs|` > 10 minutes on a processed batch; data
    `{ deviceId, deviceName, offsetMinutes }`; deep link `/security?tab=devices`.
- Jobs (queue `gate`, tag `safety`: run for SUSPENDED, skip CLOSED societies): `gate:sync-batch-purge` daily 03:10 IST (rows with `receivedAt`
  older than 90 days, 1,000 per loop); `gate:sync-stale-sweep` every 10 minutes (PROCESSING started > 15 minutes ago → FAILED with
  `completedAt`, no audit).
- Module 05: export provider `gate-sync` → `offline_sync_batches.csv` (all columns except `requestHash`; `resultSummary` as JSON text); purge
  handler `gate-sync`, order 141 (before module 17's 140).

## 6. Lane B (8.9 table B): what the server supports

Lane B items are not batch events (the batch route answers 400 for their types). The console sends each to its own route, in `seq` order,
between batches, with `Idempotency-Key = clientEventId`. Checked on `dev` (modules 15, 17, 19, 20):

| Item                    | Route                                                  | Suspended                   | `Idempotency-Key` honoured                     | Replay of a sent item                                                                                                                           | Notes for the engine                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------ | --------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SHIFT_END               | `POST /gate/shift/end` (17)                            | allow                       | no (header ignored)                            | second call: `404 SHIFT_NOT_FOUND` (no shift on duty) → treat as done                                                                           | body `{ checklist, note?, handoverToUserId?, clientEventId?, deviceRecordedAt? }`; **`checklist` must answer all six keys** (`gateKeys`, `keyRegisterChecked`, `cctvWorking`, `torchCharged`, `barrierWorking`, `tabletOnCharger`) with booleans, else `422 CHECKLIST_INCOMPLETE`; needs `visitor.shift_handover_log` (402 otherwise) |
| STAFF_ENTRY             | `POST /gate/staff/entries` (20)                        | allow                       | no (body `clientEventId` is the key)           | `200 "Already recorded"` (`replayed: true`) instead of `201`                                                                                    | body requires `clientEventId` (UUID v4) and `occurredAt` (optional) for the device time                                                                                                                                                                                                                                               |
| BUILDING_ISSUE          | `POST /gate/building-issues` (15)                      | allow                       | yes (`idempotency()`; same key + body replays) | `Idempotent-Replay: true`; `409 REQUEST_IN_PROGRESS` while the first runs (retry in 1 s)                                                        | no `gateDevice()` on this route (module 15 decision)                                                                                                                                                                                                                                                                                  |
| GUEST_PARKING_CHECK_OUT | `POST /gate/parking/guest-sessions/:id/check-out` (19) | allow                       | no (header ignored)                            | a second check-out answers `200` with the ended row (naturally idempotent); leave `version` out on replays (a stale one is `409 STALE_VERSION`) | permission is `gate.visitors.edit` (spec 8.9 says `gate.vehicles.create`); body `{ version? }`                                                                                                                                                                                                                                        |
| PARKING_VIOLATION       | `POST /gate/parking/violations` (19)                   | **allow (added here, D18)** | yes (`idempotency()`)                          | `Idempotent-Replay: true`                                                                                                                       | needs `parking.parking_fines`                                                                                                                                                                                                                                                                                                         |

## 7. Decisions and deviations

- **D1** Unexpected error inside the loop: the batch is stored `FAILED` with the results of the items already run (counts may sum to less than
  `eventCount`) and the route answers `500`; the client re-sends the same batch (BR-27-39), already applied items return `DUPLICATE`.
- **D2** Item checks in this order: relief actor (BR-27-37) → permission (8.9) → entitlement (8.9, cached per batch) → `TARGET_REJECTED` →
  `gateEvents.apply` in its own transaction (module 17 adds a savepoint; a `deferFail` keeps its counter).
- **D3** Relief: `ctx.relayedBy` (new optional `Ctx` field) makes module 01 `audit()` add `after.relayedBy` to every audit row written while
  applying the item; `ctx.user` is the recording guard (rows get `createdBy` = that guard). Eligibility = ACTIVE gate-scope membership +
  `guardDevices.hasGuardPin` + active user. `guardDevices.hasGuardPin(societyId, deviceId, userId)` already existed in module 17's public
  service (8.15), so module 17 needed no change.
- **D4** `TARGET_REJECTED` applies to a `targetClientEventId` that was REJECTED earlier in the same batch, or whose latest result in this
  device's batches of the last 90 days is REJECTED. Any other missing target is module 17's own `*_NOT_FOUND`.
- **D5** A repeat with the same `clientBatchId` from another device of the society is `409 BATCH_PAYLOAD_MISMATCH`.
- **D6** `GET /gate/console/config` also returns `permissions` (the caller's `gate.*` keys), as the brief asked; spec 8.5 lists none.
- **D7** `features.moves` is on when either move workflow is on.
- **D8** Admin list answers `data: { items, summary }` with top-level `pagination` (module 17 patrol rounds pattern).
  `oldestPendingAgeHours` counts PROCESSING and FAILED batches.
- **D9** Admin `from`/`to` are IST days (`+05:30`, as module 17); one bound alone is open-ended.
- **D10** Purge order 141 (module 05 runs the highest order first; module 17 is 140), which is the spec's "39 before 40".
- **D11** Both jobs use tag `safety` (allowed for SUSPENDED, refused for CLOSED, as 9.1 asks).
- **D12** Rate limit (30 / minute / device) runs before validation, so invalid calls count.
- **D13** Body size: the parsed body re-serialised as JSON must be ≤ 512 KB (the global JSON parser allows 1 MB; above that the
  parser answers 413).
- **D14** `updatedBy` is the session user on a re-run (attempt ≥ 2), else NULL.
- **D15** Seed: the samples go to Sky Heights (Green Park is Starter: no devices, no console), three rows: COMPLETED (8 events, one
  DUPLICATE), PARTIAL (`PASS_EXPIRED` rejection and an `EXIT_DUPLICATE` conflict), COMPLETED with `attemptCount = 2`.
- **D16** `X-App-Version` is not read; the batch carries `appVersion`.
- **D17** The migration adds `ck_osb_status` and `ck_osb_attempts` (1–255) and an index on `createdBy` (FK) beyond the spec list.
- **D18** Spec section 17 puts the lane B routes on the suspended allow-list: `POST /gate/parking/violations` lacked it and now has
  `routeMeta({ suspended: 'allow' })` (one line in module 19). The other four already had it.
- **D19** Photo rule for batch items (BR-17-24, BR-27-54): every event applied through `POST /gate/sync/batch` counts as offline captured for
  `PHOTO_REQUIRED`, whatever the age of `deviceRecordedAt` (module 17 alone calls an event offline only when it is more than 2 minutes old,
  so a quick resync of an offline Guest / Service / Other walk-in without its photo was rejected). The batch service sets the new optional
  `ctx.viaSyncBatch = true` (also on relief actors); module 17's walk-in reads it only for the photo rule. The stored `offlineCaptured`,
  the BR-17-17 offline approval rule and the online routes (`POST /gate/visitors/entries`, `gateEvents.apply` without the flag) are
  unchanged.
- **D20** Photo upload (BR-27-54): module 01's file service (`POST /files/upload-url`, `PUT`, `POST /files/:id/complete`) is NOT built, so
  there is no production upload yet. Until it lands the console uploads through the development route
  `POST /api/v1/dev/files?societyId=&ownerUserId=&name=&purpose=` (raw body, `Content-Type` = the image type, answer `201 { fileId }`), which
  is mounted only when `NODE_ENV` is not `production`. That route now checks the module 01 purpose table for the gate purposes
  (`GATE_FILE_RULES`): `VISITOR_PHOTO` image/jpeg or image/webp up to 2 MB, `SECURITY_EVIDENCE` image/jpeg, image/png or image/webp up to
  5 MB; otherwise `400 FILE_TYPE_NOT_ALLOWED` / `400 FILE_TOO_LARGE`. A PNG `VISITOR_PHOTO` is refused (module 01), so the engine must send
  the BR-27-54 JPEG. A production build against a production API has no upload: walk-ins needing a photo fall back to the BR-27-54 offline
  path (sent without the photo through the batch, D19) until module 01 ships.

## 8. Tests

`tests/modules/gate-console/` (phase P15): `sync.batch.test.ts` (T27-01 to T27-17, T27-45: idempotent repeat, payload mismatch, in-progress,
concurrency, stale re-run, PARTIAL / FAILED, TARGET_REJECTED, entitlement and permission per item, relief allowed and refused, validation,
revoked device, suspended and closed society, Starter 402, rate limit, clock notification, no personal data in rows), `sync.admin.test.ts`
(config shape, settings ranges, device history, admin list filters, sort, summary, detail, T27-18 isolation, T27-19 permission),
`sync.jobs.test.ts` (stale sweep, T27-22 purge job, T27-23 purge order, T27-24 export, templates, seed). Helpers in `sync.helpers.ts`.
