# Module 27: Guard Console (backend, folder `gate-console`)

Spec: `Society_Management_Build_Modules/Markdown_for_AI/27_Guard_Console.md`. Module 17 (`src/modules/gate`) owns every other gate route,
`gateEvents.apply`, devices, shifts and the `sa_gate_device` cookie; read its README first. This file is the contract the FE engine (27.3), the
FE screens (27.2, 27.4, 27.7) and later parts work from. Where the spec is loose, the decision is written in section 7 and wins.

Contents: 1 files · 2 endpoints · 3 RESPONSE CONTRACT · 4 error codes · 5 notifications, realtime, audit, jobs · 6 lane B · 7 decisions ·
8 tests · 9 27.5 backend (daily work routes) · 10 27.6 backend (safety routes) · 11 27.7 and 27.8 backend (shift records, sync screens,
device behaviour).

Status: **27.1 offline sync backend: done** (branch `tmp/27-be`). **27.5 backend: done** (branch `tmp/27-5-be`, section 9).
**27.6 backend: done** (branch `tmp/27-6-be`, section 10). **27.7 and 27.8 backend: done** (branch `tmp/27-78-be`, section 11).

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

`data.devices` (added in 27.7, D25, section 11.4) lists every ACTIVE device of the society for the "not synced for 24 hours" banner; the
list filters do not apply to it.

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

## 9. 27.5 backend: routes of the daily work screens (F07, F09, F10, F15 to F20)

Audit of every route the 27.5 screens call (spec 27 sections 5.7, 5.9, 8.9, 11.2, 17), done on `tmp/27-5-be`. Pinned by
`tests/modules/gate-console/daily.test.ts` (route contract table: permission, suspended allow-list, required `Idempotency-Key`, entitlement).
All paths are under `/api/v1`, all answers use the module 01 envelope, every route needs the GATE session; "device" = the `sa_gate_device`
cookie (`401 DEVICE_NOT_PAIRED` / `DEVICE_REVOKED`). Order on every route: society → permission (403) → device (401) → plan (402) →
validation (400). Standard errors on every route and not repeated below: `400 VALIDATION_FAILED` (`errors[].field`), `401`, `402
FEATURE_NOT_IN_PLAN`, `403 PERMISSION_DENIED`, `423 SOCIETY_CLOSED`, and `423 SOCIETY_SUSPENDED` on writes that are not on the allow-list.

### 9.1 What changed in 27.5

| Change                                                                                                                      | Where                                                                                                   | Why                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NEW `GET /gate/notices`                                                                                                     | module 16 `communication.gate.{notices,routes}.ts`, mounted in `app.ts`                                 | spec 27 section 17 (F20)                                                                                                                                                                                                                                                                                         |
| `DELIVERY_COLLECT` / `DELIVERY_RETURN` resolve `targetClientEventId` (and their replay check names the target the same way) | module 17 `gate.gatevisitors.events.ts`, `gate.events.ts`                                               | a parcel received and collected or returned during one outage was `REJECTED DELIVERY_NOT_FOUND` (only `targetId` was read)                                                                                                                                                                                       |
| `gateDevice()` on `GET /gate/move-requests`, `POST …/:id/start`, `POST …/:id/complete`, `GET /gate/renovation-permits`      | module 09 `residents.part2.routes.ts`, `residents.part3.routes.ts`                                      | spec 09 section 17: every `/gate/*` route of module 09 runs the device check; it was missing                                                                                                                                                                                                                     |
| `GET /gate/move-requests` items carry `version`                                                                             | `residents.moves.service.ts` (`gateList`; the module 17 reader `moveRequests.listForGate` is unchanged) | start and complete require `version`, the list did not give it                                                                                                                                                                                                                                                   |
| `POST /gate/move-requests/:id/start` and `…/complete` answer the gate item (9.7), not the admin DTO                         | `gateMoveDto`                                                                                           | the admin DTO leaked the gate pass code, dues, deposit, requester name and mover mobile to the guard                                                                                                                                                                                                             |
| Optional `Idempotency-Key` on move start / complete and on `POST /gate/parking/guest-sessions/:id/check-out`                | new `idempotencyWhenKeyed()` in `middlewares/idempotency.middleware.ts`                                 | the console retries with `Idempotency-Key = clientEventId`; with the key a retry replays the first answer (`Idempotent-Replay: true`) instead of `409 STALE_VERSION` / `INVALID_STATE`; without the key the routes behave as before (older callers keep working); the registry still reports `idempotent: false` |

Checked and unchanged (already right): deliveries, keys, access-card lookup, staff search / lookup / entries, building issues, vehicle lookup /
search / cache, amenity today / check-in, guest slots and check-in, parking violations, `KEY_ISSUE` / `KEY_RETURN` through the batch.

### 9.2 How each screen sends its writes

| Screen action                             | How (BR-27-24, BR-27-26)                                                                                                         | Replay key                                                          | Suspended (module 05)                                             | Offline (5.7)                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------- |
| Delivery receive / collect / return       | batch events `DELIVERY_RECEIVE`, `DELIVERY_COLLECT`, `DELIVERY_RETURN` (direct send when the outbox is empty: the online routes) | `clientEventId` (batch); receive route also needs `Idempotency-Key` | allow                                                             | yes (collect code checked at replay, BR-27-53) |
| Key issue / return                        | batch events `KEY_ISSUE`, `KEY_RETURN` (online: `/gate/keys/issue`, `/gate/keys/:id/return`)                                     | `clientEventId`; issue route also needs `Idempotency-Key`           | allow                                                             | yes                                            |
| Staff / help IN or OUT                    | lane B `STAFF_ENTRY` → `POST /gate/staff/entries`                                                                                | body `clientEventId` (header ignored)                               | allow                                                             | partly (cached cards)                          |
| Building issue                            | lane B `BUILDING_ISSUE` → `POST /gate/building-issues`                                                                           | `Idempotency-Key` (required)                                        | allow                                                             | yes (queued)                                   |
| Guest parking check-out                   | lane B `GUEST_PARKING_CHECK_OUT` → `POST /gate/parking/guest-sessions/:id/check-out`                                             | `Idempotency-Key` (optional, send it)                               | allow                                                             | yes (queued)                                   |
| Guest parking at walk-in / pass admit     | inside the `VISITOR_ENTRY_CREATE` / `PASS_ADMIT` payload (`guestParking: { slotId?, hours? }`, BR-27-49)                         | the event's `clientEventId`                                         | allow                                                             | yes                                            |
| Guest parking check-in (separate, online) | `POST /gate/parking/guest-sessions`                                                                                              | `Idempotency-Key` (required)                                        | **blocked** (module 05: "all other module 19 writes are blocked") | no                                             |
| Move start / complete                     | online only → `POST /gate/move-requests/:id/start` or `…/complete`                                                               | `Idempotency-Key` (optional, send it)                               | **blocked** (not on the module 05 list)                           | no (needs `version`)                           |
| Amenity check-in                          | online only → `POST /gate/amenity-bookings/check-in`                                                                             | `Idempotency-Key` (required)                                        | allow (BR-18-46)                                                  | no                                             |
| Reads (lists, lookups, caches, notices)   | GET                                                                                                                              | —                                                                   | reads are never blocked                                           | cached where 5.7 says                          |

Never send lane B items or online-only actions inside `POST /gate/sync/batch` (400). A lane B `409 REQUEST_IN_PROGRESS` retries after 1 s;
`423 SOCIETY_SUSPENDED` on a blocked route is HOLD (BR-27-29); other 4xx are REJECTED with the code below.

### 9.3 F07 Delivery and Parcel Register (module 17)

| Method, path                        | Perm · plan                                                                  | Body / query                                                                                                                                                          | `data` of the answer                                                                                                                                                                                                                                                        | Codes                                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/deliveries`              | `gate.deliveries.view` · `visitor.leave_at_gate_parcel_room` (read) · device | `status` (default `AT_GATE`), `unitId`, `olderThanHours` 0–720, `q`, `sortBy`, `page`, `limit`                                                                        | list of `{ id, unitId, unitLabel, courierName, recipientName, packageCount, shelfLabel, isPerishable, status, receivedAt, ageHours, codeLocked, handoverAllowed, hasPhoto, collectedAt, collectedByName, collectMethod, returnedAt, returnReason, version }` + `pagination` | —                                                                                                                                  |
| POST `/gate/deliveries`             | `gate.deliveries.create` · same · device · **`Idempotency-Key` required**    | `{ clientEventId, unitId, courierName 2–60, recipientName?, packageCount? 1–20, shelfLabel?, isPerishable?, photoFileId?, deviceRecordedAt? }`                        | `201 { id, unitLabel, status: 'AT_GATE', receivedAt }` (code never returned); same `clientEventId` with another key → `200 { …, duplicate: true }`                                                                                                                          | `404 UNIT_NOT_FOUND`, `409 CLIENT_EVENT_CONFLICT`, `422 FILE_NOT_LINKABLE`                                                         |
| POST `/gate/deliveries/:id/collect` | `gate.deliveries.edit` · same · device                                       | `{ method: CODE\|RESIDENT_CONFIRMED\|OVERRIDE, code? (4 digits, CODE), collectedByName 2–120, overrideReason? 10–300 (OVERRIDE), clientEventId?, deviceRecordedAt? }` | `{ id, status: 'COLLECTED', collectedAt }`; same `clientEventId` again → `200`                                                                                                                                                                                              | `404 DELIVERY_NOT_FOUND`, `409 INVALID_STATE`, `422 DELIVERY_CODE_INVALID`, `422 HANDOVER_NOT_ALLOWED`, `429 DELIVERY_CODE_LOCKED` |
| POST `/gate/deliveries/:id/return`  | same                                                                         | `{ reason 3–300, clientEventId?, deviceRecordedAt? }`                                                                                                                 | delivery (list item shape, `status: 'RETURNED'`)                                                                                                                                                                                                                            | `404 DELIVERY_NOT_FOUND`, `409 INVALID_STATE`                                                                                      |

Batch events (payload = the body above without `clientEventId`/`deviceRecordedAt`, which the envelope carries): `DELIVERY_RECEIVE`;
`DELIVERY_COLLECT` and `DELIVERY_RETURN` with `targetId` (server id) **or** `targetClientEventId` (the receive's `clientEventId`, same or earlier
batch). Item results: `entityType: 'delivery'`, `entityId` = delivery id; a resend is `DUPLICATE`; same `clientEventId` with another target or
body is `REJECTED CLIENT_EVENT_CONFLICT`. Offline collect (BR-27-53): send `method: 'CODE'` with the typed code; a replay may answer
`REJECTED` `DELIVERY_CODE_INVALID`, `DELIVERY_CODE_LOCKED` or `HANDOVER_NOT_ALLOWED` → failure queue "Parcel handed over without a valid code".

### 9.4 F09 Staff and Help (module 20)

| Method, path                                      | Perm · plan                                                                      | Body / query                                                                                                                                                                                                           | `data`                                                                                                                                                                                                                                                    | Codes                                                                                                                                                                                                                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET `/gate/staff/search`                          | `gate.staff_entry.create` · `staff.gate_entry_and_exit_for_help` (read) · device | `q` 2–40 (name prefix or last 4 digits), `personType?`                                                                                                                                                                 | up to 20 person cards (shape below)                                                                                                                                                                                                                       | `429 RATE_LIMITED` (60/min/user)                                                                                                                                                                                                                                                     |
| POST `/gate/staff/lookup`                         | same; suspended allow                                                            | exactly one of `qrPayload` ≤ 120, `passcode` 6 digits                                                                                                                                                                  | person card `{ personType, personId, name, label, photoFileId, status, verificationStatus, mobile (masked), units[], todaySchedule[{ unitLabel, from, to }], insideNow, openVisitId, canEnter, blockReason, onAbsenceToday }` (`Cache-Control: no-store`) | `404 CREDENTIAL_NOT_RECOGNISED`, `429 RATE_LIMITED` (30/min)                                                                                                                                                                                                                         |
| POST `/gate/staff/entries` (lane B `STAFF_ENTRY`) | same; suspended allow; **key = body `clientEventId`**                            | `{ clientEventId (UUID v4), personType: STAFF\|HELP, personId, method: GUARD_QR\|GUARD_PASSCODE\|GUARD_SEARCH, direction: IN\|OUT, occurredAt? (= deviceRecordedAt offline), locationNodeId?, overrideReason? 5–200 }` | `201 { visitId, personType, personId, direction, inAt, outAt, isOfflineCapture, notifiedUnits, replayed: false }`; a resend answers **`200` with `replayed: true`** (message "Already recorded")                                                          | `404 STAFF_NOT_FOUND`, `HELP_NOT_FOUND`, `LOCATION_NOT_FOUND`; `409 ALREADY_INSIDE`, `NOT_INSIDE`, `IDEMPOTENCY_KEY_REUSED` (same id, other person/direction); `422 PERSON_BLACKLISTED`, `PERSON_NOT_ALLOWED`, `HELP_NO_ACTIVE_UNITS`, `VERIFICATION_REQUIRED`, `EVENT_TIME_INVALID` |
| GET `/gate/staff/inside`                          | same (read)                                                                      | none                                                                                                                                                                                                                   | `{ staff: [...], help: [...] }` (masked)                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                    |

### 9.5 F10 Vehicle Lookup (module 19)

| Method, path                | Perm · plan                                                           | Query                      | `data`                                                                                                                      | Codes                          |
| --------------------------- | --------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| GET `/gate/vehicles/lookup` | `gate.vehicles.view` · `parking.guard_vehicle_lookup` (read) · device | `regNo`                    | lookup result (module 19 8.12, no phone)                                                                                    | `422`, `429` (120/min/user)    |
| GET `/gate/vehicles/search` | same                                                                  | `q` 4–12 after normalising | up to 10 lookup results                                                                                                     | `429`                          |
| GET `/gate/vehicles/cache`  | same; `Cache-Control: no-store`                                       | `since?` ISO instant       | `{ full, serverTime, items: [{ regNo, vehicleClass, make, colour, unitLabel, slots[], ownerFirstName, status, deleted }] }` | `400` (`since` not an instant) |

Cache rules (BR-27-16, module 19 BR-19-61): no `since` → full snapshot (≤ 20,000 items, gzip when `Accept-Encoding: gzip`, audited). With `since`
= the **previous answer's `serverTime`** (not the tablet clock) → delta: changed vehicles and vehicles of flats whose slots changed;
`deleted: true` items (with `make`, `colour`, `ownerFirstName` null and `slots: []`) are removed locally. The server answers `full: true`
instead of a delta when `since` is older than 7 days or in the future, or when the delta would exceed 20,000 rows: then replace the store.
Offline lookups are not audited.

### 9.6 F15 Building Issue (module 15)

| Method, path                                           | Perm · plan                                                                          | Body / query                                                                                                                                                                                                                                             | `data`                                                                                                                     | Codes                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/ticket-categories`                          | `gate.building_issues.create` · `helpdesk.building_issue_reporting_by_anyone` (read) | none                                                                                                                                                                                                                                                     | building categories (module 15 shape, with sub-categories)                                                                 | —                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET `/gate/building-issues/similar`                    | same                                                                                 | `locationNodeId`, `categoryId`, `q?` 2–100                                                                                                                                                                                                               | `{ items: [{ id, ticketNo, title, status, priority, locationLabel, upvoteCount, createdAt, … }] }`                         | —                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST `/gate/building-issues` (lane B `BUILDING_ISSUE`) | same; suspended allow; **`Idempotency-Key` required** (= `clientEventId`)            | `{ locationNodeId? \| qrToken? (12 chars; one of them), affectedLevel? SOCIETY\|BUILDING\|FLOOR, categoryId, subCategoryId?, urgency: NORMAL\|URGENT\|EMERGENCY, title? 5–150, description? ≤ 2000, assetId?, duplicateReason? 10–300, fileIds? (0–6) }` | `201 { id, ticketNo, status, priority, affectedUnitCount }`; same key + body → first answer with `Idempotent-Replay: true` | `404 LOCATION_NOT_FOUND`, `QR_NOT_FOUND`, `CATEGORY_NOT_FOUND`; `409 SIMILAR_ISSUE_EXISTS` (`errors[]` = ticket ids; resubmit as a new event with `duplicateReason`), `IDEMPOTENCY_KEY_REUSED`, `REQUEST_IN_PROGRESS` (retry in 1 s); `402` (`qrToken` without QR ticketing); `422 LOCATION_ARCHIVED`, `AFFECTED_LEVEL_INVALID`, `CATEGORY_ARCHIVED`, `CATEGORY_SCOPE_MISMATCH`, `SUBCATEGORY_PARENT_MISMATCH`, `FILE_NOT_LINKABLE` |

These module 15 routes do not run `gateDevice()` (module 15 decision, 27.1 section 6); sending the cookie does no harm.

### 9.7 F16 Moves and Renovations (module 09)

| Method, path                            | Perm · plan                                                                           | Body / query                                                                         | `data`                                                                                                                                                                                                             | Codes                                                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/move-requests`               | `gate.visitors.view` · device (plan checked per move type in the service)             | `date?` `YYYY-MM-DD`, today − 1 … today + 7 (default today)                          | list of `{ id, unitLabel, type: MOVE_IN\|MOVE_OUT, slotStart 'HH:mm', slotEnd, liftLabel, vehicleNumber, moverCompany, helperCount, itemsNote, status: APPROVED\|IN_PROGRESS, version }` (no gate pass code)       | `422 VALIDATION_FAILED` (date out of range)                                                                                                                                                               |
| POST `/gate/move-requests/:id/start`    | `gate.visitors.edit` · device · **`Idempotency-Key` optional (send `clientEventId`)** | `{ gatePassCode (8 chars, the code the resident shows, case-insensitive), version }` | gate move item = the list item + `startedAt`, `completedAt` (ISO or null)                                                                                                                                          | `404 MOVE_REQUEST_NOT_FOUND`, `409 INVALID_STATE` (not APPROVED), `409 STALE_VERSION`, `422 GATE_PASS_INVALID` (wrong code or not the move date), `402` (move workflow off), `409 IDEMPOTENCY_KEY_REUSED` |
| POST `/gate/move-requests/:id/complete` | same                                                                                  | `{ note? 0–300, version }`                                                           | gate move item                                                                                                                                                                                                     | `404`, `409 INVALID_STATE` (not IN_PROGRESS), `409 STALE_VERSION`, `402`                                                                                                                                  |
| GET `/gate/renovation-permits`          | `gate.visitors.view` · device · `residents.renovation_permits` (read)                 | `date?` (default today)                                                              | list of `{ id, unitLabel, contractorName, contractorCompany, contractorMobile (masked), workerCount, dailyStartTime 'HH:mm', dailyEndTime, status: IN_PROGRESS\|SUSPENDED, conditions }` (empty on a non-work day) | —                                                                                                                                                                                                         |

Renovations have **no gate start/complete**: spec 09 gives start (`POST /renovation-permits/:id/start`) and work-done only to the admin
(`residents.requests.edit`) and the resident; the guard checks the contractor pass against this list (read only, cached). Moves: start and
complete need the network (5.7) and are blocked while the society is SUSPENDED (module 05 list); show the error, do not queue. Realtime
`gate.move.updated` / `gate.renovation.updated` trigger a refetch.

### 9.8 F17 Amenity Check-in (module 18)

| Method, path                           | Perm · plan                                                                            | Body / query                                                                                                                 | `data`                                                                                                                                                                             | Codes                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/amenity-bookings/today`     | `gate.amenities.view` · `amenities.qr_check_in` (read) · device                        | none                                                                                                                         | list of `{ id, bookingNo, amenityName, unitLabel, bookerFirstName, slotLabel, startAt, endAt, headcount, status: CONFIRMED\|CHECKED_IN\|COMPLETED\|NO_SHOW }`, sorted by `startAt` | —                                                                                                                                                   |
| POST `/gate/amenity-bookings/check-in` | `gate.amenities.edit` · same · device; suspended allow; **`Idempotency-Key` required** | exactly one of `qrToken` (`^[A-Z2-7]{32}$`) or `bookingNo` (`BKG/2026-27/000123`, with `unitLabel` 1–20); `actualHeadcount?` | `{ id, bookingNo, amenityName, unitLabel, slotLabel, status: 'CHECKED_IN', checkedInAt, headcount }`; an already CHECKED_IN booking answers `200` unchanged                        | `404 CHECKIN_TOKEN_INVALID`, `409 INVALID_STATE`, `422 CHECKIN_WINDOW_CLOSED` (`errors[0]` gives `allowedFrom`), `429 RATE_LIMITED` (60/min/device) |

Caching the today list (5.7 "today's list is cached"): it is the whole society day (bookings of today's society date plus any overlapping now),
not paged, no amounts or tokens, ids stable, so the console replaces its stored copy on every fetch (keyed by the society date) and refetches
on open and after a check-in. Check-in itself needs the network.

### 9.9 F18 Guest parking (module 19)

| Method, path                                                                         | Perm · plan                                                                                                  | Body / query                                                                                                         | `data`                                                                                                                                                                                                                                               | Codes                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/parking/guest-slots`                                                      | `gate.visitors.view` · `parking.visitor_parking` (read) · device                                             | `vehicleClass?`                                                                                                      | `{ free: [{ id, slotCode, vehicleClass, location }], active: [{ id, slotCode, guestName, guestRegNo, hostUnitLabel, guestEndsAt, overstay }], bookingsToday: [{ id, slotCode, guestName, guestRegNo, hostUnitLabel, guestStartsAt, guestEndsAt }] }` | —                                                                                                                                                                                                                                                 |
| POST `/gate/parking/guest-sessions`                                                  | `gate.visitors.create` · same · device · **`Idempotency-Key` required**; blocked while SUSPENDED             | `{ visitorEntryId, hostUnitId (or null), regNo 4–16, guestName 2–80, slotId?, allotmentId?, hours?, vehicleClass? }` | `201` session `{ id, slotCode, guestName, guestRegNo, hostUnitLabel, status, guestStartsAt, guestEndsAt, guestCheckedOutAt, oneTimeChargePaise, oneTimeInvoiceId, version }`                                                                         | `404 VISITOR_ENTRY_NOT_FOUND`, `ALLOTMENT_NOT_FOUND`, `SLOT_NOT_FOUND`; `409 GUEST_SLOT_UNAVAILABLE`, `NO_FREE_GUEST_SLOT`, `GUEST_ALREADY_PARKED`; `422 SLOT_NOT_GUEST`, `SLOT_OUT_OF_SERVICE`, `GUEST_WINDOW_INVALID`, `VEHICLE_NUMBER_INVALID` |
| POST `/gate/parking/guest-sessions/:id/check-out` (lane B `GUEST_PARKING_CHECK_OUT`) | `gate.visitors.edit` · same · device; suspended allow; **`Idempotency-Key` optional (send `clientEventId`)** | `{ version? }` (leave it out on queued items)                                                                        | session (status `ENDED`); a second check-out without a key also answers `200` with the ended row                                                                                                                                                     | `404 ALLOTMENT_NOT_FOUND`, `409 INVALID_STATE` (SCHEDULED or CANCELLED), `409 STALE_VERSION` (only when `version` is sent and wrong, and no key replays it), `409 IDEMPOTENCY_KEY_REUSED`                                                         |

In the walk-in and pass-admit flows guest parking travels inside the entry payload (`guestParking: { slotId?, hours? }`), online or queued;
use the separate check-in route only for an online guest who is already inside.

### 9.10 F19 Keys and Access Cards (module 17)

| Method, path                                        | Perm · plan                                                                           | Body / query                                                                                                                                                                                                                                                                                                                                             | `data`                                                                                             | Codes                                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| GET `/gate/keys`                                    | `gate.visitors.view` · `visitor.access_cards_and_key_register` (read) · device        | `status` (default `OUT`, or `ALL`), `overdueOnly`, `keyTag`, `q`, `from`, `to`, `sortBy`, `page`, `limit`                                                                                                                                                                                                                                                | list of key entries (shape below) + `pagination`                                                   | —                                                                                                                          |
| POST `/gate/keys/issue` (batch `KEY_ISSUE` offline) | `gate.visitors.edit` · same · device; suspended allow; **`Idempotency-Key` required** | `{ keyLabel 2–60, keyTag (1–20 letters, digits, dashes; upper-cased), locationNodeId?, issuedToType: RESIDENT\|STAFF\|VENDOR\|GUARD\|OTHER, issuedToName 2–120, issuedToMobile? (VENDOR, OTHER), issuedToUserId?, unitId? (RESIDENT), purpose 3–200, dueBackAt (now + 15 min … + 30 days), depositPaise?, clientEventId (required), deviceRecordedAt? }` | `201` key entry; same `clientEventId` again → `200` with `duplicate: true`                         | `404 UNIT_NOT_FOUND`, `409 KEY_ALREADY_OUT`, `422 DUE_BACK_INVALID`, `DEPOSIT_UNIT_REQUIRED`                               |
| POST `/gate/keys/:id/return` (batch `KEY_RETURN`)   | same; suspended allow                                                                 | `{ note? 0–300, deductionPaise?, version?, clientEventId?, deviceRecordedAt? }`                                                                                                                                                                                                                                                                          | key entry (`RETURNED`); a replay of the same `clientEventId` → `200`                               | `404 KEY_ENTRY_NOT_FOUND`, `409 INVALID_STATE`, `409 STALE_VERSION` (only with `version`), `422 DEDUCTION_EXCEEDS_DEPOSIT` |
| GET `/gate/access-cards/lookup`                     | `gate.visitors.view` · same (read) · device                                           | exactly one of `cardNumber` (3–32) or `rfidUid` (8–32 hex)                                                                                                                                                                                                                                                                                               | `{ id, cardNumber, status, holderName, holderType, unitLabel, validUntil, zones: [{ id, name }] }` | `404 ACCESS_CARD_NOT_FOUND` (no open card)                                                                                 |

Key entry: `{ id, keyLabel, keyTag, locationNodeId, locationName, issuedToType, issuedToName, issuedToMobile (masked), issuedToUserId, unitId,
unitLabel, purpose, issuedAt, issuedByName, issuedGateName, dueBackAt, status: OUT\|RETURNED\|LOST, overdue, returnedAt, receivedByName,
returnNote, lostAt, lostNote, depositPaise, depositId, depositStatus, depositRefundedPaise, version, createdAt }`. Batch: `KEY_ISSUE` (payload
= issue body without `clientEventId`/`deviceRecordedAt`), `KEY_RETURN` with `targetId` or `targetClientEventId` (the issue's id); item
`entityType: 'key_register_entry'`. Card lookup is online only (not cached).

### 9.11 F20 Notices (module 16, NEW)

`GET /gate/notices` · `gate.visitors.view` · `communication.notice_composer` (read; every plan) · device · no query keys (unknown keys
`400`) · `Cache-Control: no-store`.

```json
{
  "success": true,
  "message": "OK",
  "data": [
    {
      "id": 41,
      "title": "Water tank cleaning on Sunday",
      "bodyText": "Keep the terrace door locked after 6 pm …",
      "category": "MAINTENANCE",
      "priority": "HIGH",
      "isPinned": true,
      "publishedAt": "2026-10-31T03:00:00.000Z",
      "expiresAt": null
    }
  ]
}
```

- Which notices: `status = PUBLISHED`, not past `expiresAt`, `audienceType = ROLES` and `audienceRoleKeys` names at least one role of this
  society whose scope is `gate` (guards) or `work` (staff). Resident audiences (`ALL`, `BUILDINGS`, `UNITS`) and committee-only role lists are
  not shown. At most 20, `publishedAt` desc then `id` desc (sort pinned first on the client if wanted).
- Text only: `bodyText` (plain text of the sanitised body), never HTML, author, receipts, attachments or any personal data. Read only: no
  read receipts are written for the gate.
- Offline: cache the last answer (5.7 "cached last 20, read only"); replace it on every successful fetch.
- Errors: standard only (`401 DEVICE_NOT_PAIRED` without the cookie, `403 PERMISSION_DENIED`).

### 9.12 Open points

- Spec 27 8.9 says lane B `GUEST_PARKING_CHECK_OUT` needs `gate.vehicles.create`; module 19 uses `gate.visitors.edit` (unchanged, 27.1 section 6).
- Move start / complete and separate guest check-in are not on the module 05 suspended allow-list (module 05 6.2.1 is the owner and lists
  neither); they stay blocked while SUSPENDED. Spec 27 5.7 keeps them online-only, so the console shows the `423` message instead of queuing.
- The module 16 emergency gate routes and the module 15 building-issue routes still run without `gateDevice()` (out of 27.5, unchanged).
  27.6 added it to the module 16 emergency gate routes (section 10.1); module 15 stays without it.

Tests for 27.5: `tests/modules/gate-console/daily.test.ts` (route contract table for every route above; `DELIVERY_*` with `targetClientEventId`,
wrong code, resubmit, replays; `KEY_*` issue and return in one batch, replay, second issue rejected), `tests/modules/communication/
communication.gate.notices.test.ts` (filter, order, shape, 20 limit, 400/401/403), `tests/modules/residents/moves.test.ts` (version in the list,
trimmed answer, key replay and reuse, 401 without the device on the four module 09 gate routes), `tests/modules/parking/parking.guest.test.ts`
(check-out key replay and reuse).

## 10. 27.6 backend: Safety routes (F11 SOS, F12 emergency banner and roll-call, F13 patrol, F14 incident)

Audit of every route the 27.6 screens call (spec 27 BR-27-50, 51, 58, 59, 63, 67, 68; sections 5.7, 5.9, 8.9, 8.10, 11.2, 12, 17), done on
`tmp/27-6-be`. Pinned by `tests/modules/gate-console/safety.test.ts`. All paths are under `/api/v1`, all answers use the module 01 envelope,
every route needs the GATE session **and** the `sa_gate_device` cookie (`401 DEVICE_NOT_PAIRED` / `DEVICE_REVOKED`). Order on every route:
society → permission (403) → device (401) → plan (402) → validation (400). Standard errors on every route, not repeated below: `400
VALIDATION_FAILED` (`errors[].field`), `401`, `403 PERMISSION_DENIED`, `423 SOCIETY_CLOSED`. Every write below is on the module 05 suspended
allow-list (`routeMeta({ suspended: 'allow' })`), so `423 SOCIETY_SUSPENDED` never happens on them.

### 10.1 What changed in 27.6

| Change                                                                                                                                                    | Where                                                                 | Why                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOS_RAISE`, `SOS_ACK`, `SOS_RESOLVE`, `INCIDENT_CREATE` validate `payload` with the online route's Zod schema                                            | NEW module 17 `gate.safety.events.ts`, registered in `gate.events.ts` | the foundation handlers passed the raw payload to the core: a missing `title` / `note` failed inside the database and stopped the whole batch with `500` (D1). Now the item is `REJECTED VALIDATION_FAILED` and the batch goes on         |
| `SOS_ACK` / `SOS_RESOLVE` resolve `targetClientEventId` (and their replay check names the target the same way)                                            | `gate.safety.events.ts`, `gate.events.ts` `ACTION_TARGET`             | an SOS raised and then acknowledged or closed (false alarm) during one outage was `REJECTED SOS_NOT_FOUND`                                                                                                                                |
| Offline `SOS_RAISE` for a flat that already has an open SOS is `APPLIED` with the open alert's id; a resend of the same `clientEventId` stays `DUPLICATE` | `gate.safety.events.ts`                                               | spec 27 5.9 ("APPLIED with duplicate semantics, BR-17-40")                                                                                                                                                                                |
| Online `POST /gate/sos/:id/acknowledge` stores `clientEventId` in its audit row; acknowledge and resolve replay by `clientEventId`                        | module 17 `gate.sos.service.ts`, `gate.sos.routes.ts`                 | the route dropped the id, so a direct send whose answer was lost and that was then queued as `SOS_ACK` came back `REJECTED SOS_ALREADY_ACKNOWLEDGED`; now it is `DUPLICATE`, and a resend of the online call answers `200` with the alert |
| `GET /gate/sos/active` items add `raisedVia`, `acknowledgedByUserId`, `acknowledgedAt`, `responderUpdatedAt`; `Cache-Control: no-store`                   | `gate.sos.service.ts`                                                 | the console shows the responder buttons only to the acknowledging guard (BR-17-43); unmasked `raisedByMobile` (BR-27-67)                                                                                                                  |
| `gateDevice()` + `no-store` on `GET /gate/sos/:sosId/emergency-profiles`                                                                                  | module 09 `residents.routes.ts`                                       | spec 09 section 17 (every module 09 `/gate/*` route); 27.5 missed this one                                                                                                                                                                |
| `gateDevice()` on `GET /gate/emergency-broadcasts/active`, `GET …/:id/roll-call`, `POST …/:id/responses`; `no-store` on the two reads                     | module 16 `communication.emergency.routes.ts`                         | spec 27 2.1 ("every gate route needs a GATE session plus the paired device cookie"); the 27.5 audit noted it missing                                                                                                                      |

Checked and unchanged (already right): SOS routes never call `requireFeature` (BR-17-38) and the batch `EVENT_RULES` give SOS no entitlement;
SOS, patrol, incident and emergency-response writes are on the suspended allow-list; `PATROL_SCAN` (token, method, `scannedAt`, one-shot
location, observation, note, photo; `ROUND_CLOSED`); `GET /gate/patrol/rounds` (last and next 12 hours); patrol Premium gating on the routes
(402) and per batch item (`FEATURE_NOT_IN_PLAN`); incident photos (`SECURITY_EVIDENCE`), categories and severities; masked roll-call
contacts for guards; `Idempotency-Key` on emergency responses; SOS and incident notifications are sent after commit through module 16 on the
batch path too (`gateEvents.apply` keeps the item's after-commit hooks only when the item is applied).

### 10.2 How each screen sends its writes

| Screen action                       | How (BR-27-24, BR-27-26)                                                                                                | Replay key                                                                                | Offline (5.7)                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| SOS raise                           | online `POST /gate/sos` at once; offline batch event `SOS_RAISE` in the priority lane, sent first (BR-27-51)            | body `clientEventId` (required)                                                           | queued, **nobody is alerted**: show the SOS Offline screen       |
| SOS acknowledge / resolve           | online routes; offline batch `SOS_ACK` / `SOS_RESOLVE` (`targetId`, or `targetClientEventId` for an SOS raised offline) | body `clientEventId` (send it on the online call too)                                     | queued                                                           |
| SOS responder status                | online only `POST /gate/sos/:id/responder-status`                                                                       | none needed (a repeat of the same status answers 200)                                     | no (not a batch type)                                            |
| Emergency profiles                  | online only `GET /gate/sos/:sosId/emergency-profiles`                                                                   | —                                                                                         | **no, never cached** (not in IndexedDB, not in the SW)           |
| Emergency banner / roll-call        | online only GETs                                                                                                        | —                                                                                         | **no, never cached**                                             |
| Roll-call answer (Safe / Need help) | lane B → `POST /gate/emergency-broadcasts/:id/responses`                                                                | `Idempotency-Key` = `clientEventId` (**required**)                                        | no (needs the server; keep it in the outbox only while DEGRADED) |
| Patrol scan                         | batch event `PATROL_SCAN` (online: `POST /gate/patrol/scans`)                                                           | body `clientEventId`                                                                      | yes, for rounds cached before the outage (BR-27-50)              |
| Ad-hoc round / start round          | online only `POST /gate/patrol/rounds`, `POST /gate/patrol/rounds/:id/start`                                            | ad hoc: `Idempotency-Key` (required)                                                      | no                                                               |
| Incident                            | batch event `INCIDENT_CREATE` (online: `POST /gate/incidents`)                                                          | body `clientEventId`; the online route also needs `Idempotency-Key` (send the same value) | yes (photos wait in the media queue, BR-27-54)                   |

Batch item results: `entityType` `sos_alert` (SOS events), `security_incident`, `patrol_scan`; `entityId` = the row id. Item codes from
these events: `VALIDATION_FAILED`, `SOS_NOT_FOUND`, `SOS_ALREADY_ACKNOWLEDGED`, `INVALID_STATE`, `PERMISSION_DENIED` (responder rule),
`UNIT_NOT_FOUND`, `LOCATION_INVALID`, `BUSINESS_RULE_FAILED` (no flat and the device has no gate), `ROUND_NOT_FOUND`, `ROUND_CLOSED`
("Scan too late" in the failure queue), `CHECKPOINT_TOKEN_INVALID`, `CHECKPOINT_NOT_IN_ROUND`, `FILE_NOT_LINKABLE`, `CLIENT_EVENT_CONFLICT`,
`OFFLINE_EVENT_TOO_OLD`, `FEATURE_NOT_IN_PLAN` (patrol on Standard, incidents without `visitor.incident_reports`).

### 10.3 F11 SOS (module 17; spec 17 8.8)

**POST `/gate/sos`** — `gate.sos.create`, no plan check, suspended allow, `Idempotency-Key` not used (the body `clientEventId` is the key).

| Field                   | Type           | Rule                                                                            |
| ----------------------- | -------------- | ------------------------------------------------------------------------------- |
| `category`              | string         | `MEDICAL`, `FIRE`, `SECURITY`, `ELDER`, `OTHER`                                 |
| `unitId`                | int            | optional; an active flat of the society                                         |
| `locationNodeId`        | int            | optional; an active location node. With neither, the device's gate node is used |
| `note`                  | string         | optional, 0–300, no control characters                                          |
| `latitude`, `longitude` | number \| null | optional, both or neither (one-shot location, BR-27-59)                         |
| `clientEventId`         | string         | **required**, lowercase UUID                                                    |
| `deviceRecordedAt`      | ISO            | optional                                                                        |

`201` (new) or `200` with `duplicate: true` (same `clientEventId` again, or the flat already has an open SOS — then `id` is the open alert):

```json
{
  "id": 9001,
  "status": "RAISED",
  "category": "MEDICAL",
  "unitLabel": "A-101",
  "createdAt": "2026-11-01T04:30:00.000Z",
  "notified": { "guardsOnDuty": 3, "committee": 5, "emergencyContacts": 0 },
  "duplicate": false
}
```

`emergencyContacts` is counted only for a resident-app SOS (gate raises do not SMS the family). `FIRE` also starts a module 16 emergency
broadcast after commit (`emergency.started` follows). Errors: `404 UNIT_NOT_FOUND`, `422 LOCATION_INVALID`, `422 BUSINESS_RULE_FAILED`
(no flat, no place and the device has no gate).

**GET `/gate/sos/active`** — `gate.sos.create`; `Cache-Control: no-store`. `data` = array (no pagination, at most 50, newest first) of
`RAISED` and `ACKNOWLEDGED` alerts:

```json
{
  "id": 9001,
  "sosId": 9001,
  "status": "ACKNOWLEDGED",
  "category": "MEDICAL",
  "unitId": 41,
  "unitLabel": "A-101",
  "buildingName": "Tower A",
  "floor": 1,
  "locationName": null,
  "raisedByName": "Riya Shah",
  "raisedByMobile": "9812345678",
  "note": "Fell in the lobby",
  "escalationLevel": 0,
  "acknowledgedByName": "Pradeep Singh",
  "responderStatus": "ON_THE_WAY",
  "createdAt": "…",
  "raisedVia": "RESIDENT_APP",
  "acknowledgedByUserId": 77,
  "acknowledgedAt": "…",
  "responderUpdatedAt": "…"
}
```

`raisedByMobile` is unmasked on purpose (BR-27-67): show it only on the SOS card while the SOS is open, never in lists, logs or the outbox.
`raisedVia`: `RESIDENT_APP`, `GATE`, `ADMIN`. Show the responder buttons only when `acknowledgedByUserId` is the signed-in guard.

**POST `/gate/sos/:id/acknowledge`** — body `{ clientEventId?, deviceRecordedAt? }`. **POST `/gate/sos/:id/resolve`** — body `{ outcome:
'RESOLVED' | 'FALSE_ALARM', note: 3–1000, createIncident?: boolean, clientEventId?, deviceRecordedAt? }`. **POST
`/gate/sos/:id/responder-status`** — body `{ responderStatus: 'ON_THE_WAY' | 'REACHED', clientEventId?, deviceRecordedAt? }`. All three answer
`200` with the alert:

```json
{
  "id": 9001,
  "status": "ACKNOWLEDGED",
  "category": "MEDICAL",
  "raisedVia": "GATE",
  "unitId": 41,
  "unitLabel": "A-101",
  "locationNodeId": null,
  "locationName": null,
  "raisedByUserId": 77,
  "raisedByName": "Pradeep Singh",
  "note": "…",
  "escalationLevel": 0,
  "acknowledgedByName": "Pradeep Singh",
  "acknowledgedAt": "…",
  "responderStatus": null,
  "resolvedByName": null,
  "resolvedAt": null,
  "resolutionNote": null,
  "incidentId": null,
  "version": 2,
  "createdAt": "…"
}
```

Replays: acknowledge and resolve with a `clientEventId` already applied to the **same** alert answer `200` with the alert as it is now (no
second audit, notification or alarm); the same `clientEventId` on another alert is `409 CLIENT_EVENT_CONFLICT`. Errors: `404 SOS_NOT_FOUND`;
`409 SOS_ALREADY_ACKNOWLEDGED` (another responder was first; `errors[0].acknowledgedByName`); `409 INVALID_STATE` (not open; responder
update before acknowledge, or `ON_THE_WAY` after `REACHED`); `403 PERMISSION_DENIED` (responder status by someone other than the
acknowledging guard). Resolve with `createIncident: true` sets `incidentId` (category from the SOS, severity HIGH, source `SOS`).

**GET `/gate/sos/:sosId/emergency-profiles`** (module 09; spec 09 8.20, BR-09-72) — `gate.sos.create`, device, `residents.emergency_profile`
(read; `402` → hide the profile block), `Cache-Control: no-store`, every call audited:

```json
{
  "sosId": 9001,
  "unitLabel": "A-101",
  "people": [
    {
      "name": "Suman Rao",
      "age": 72,
      "bloodGroup": "B_POS",
      "isSeniorCitizen": true,
      "isDifferentlyAbled": false,
      "mobilityNote": "Uses a walker",
      "medicalNotes": "Diabetic, insulin in fridge",
      "preferredHospital": "Ruby Hall Clinic",
      "contacts": [{ "name": "Arvind Rao", "relation": "Son", "mobile": "9822012345" }]
    }
  ]
}
```

Contacts are unmasked on purpose (call buttons). Errors: `404 SOS_NOT_FOUND` (unknown, other society, **or an SOS without a flat**: call it
only when `unitId` is not null), `403 EMERGENCY_PROFILE_LOCKED` (the SOS is closed: drop the block). Online only: keep it in memory while
the card is open, never in IndexedDB or the service worker.

### 10.4 F12 Emergency banner and roll-call (module 16; spec 16 8.27, 8.29, 8.30; BR-27-68)

No plan check (BR-16-37). **GET `/gate/emergency-broadcasts/active`** — `gate.sos.create`, `no-store`; `data` = every ACTIVE broadcast:

```json
[
  {
    "id": 31,
    "type": "FIRE",
    "title": "Fire",
    "message": "Fire on the 2nd floor of tower A",
    "isDrill": false,
    "startedAt": "…",
    "collectResponses": true,
    "lastUpdateMessage": null,
    "myUnits": []
  }
]
```

`type`: `FIRE`, `GAS_LEAK`, `WATER`, `LIFT_STUCK`, `SECURITY_THREAT`, `MEDICAL`, `POWER`, `NATURAL_DISASTER`, `OTHER`. Show the banner
(type, title, DRILL when `isDrill`, `startedAt`) while the item is in the list; an empty list ends it. Roll-call only when `collectResponses`.

**GET `/gate/emergency-broadcasts/:id/roll-call`** — query `status?` (`SAFE` | `NEED_HELP` | `NO_RESPONSE`), `buildingId?`, `floor?`
(−20…200), `page`, `limit` (≤ 100, default 20); `no-store`. Answer (top-level `byFloor` next to `data`):

```json
{
  "success": true,
  "message": "OK",
  "data": [
    {
      "unitId": 41,
      "unitLabel": "A-101",
      "buildingCode": "A",
      "floor": 1,
      "status": "NO_RESPONSE",
      "peopleCount": null,
      "note": null,
      "respondedAt": null,
      "channel": null,
      "contacts": [{ "name": "Riya Shah", "mobile": "98XXXXX678" }]
    }
  ],
  "byFloor": [{ "buildingCode": "A", "floor": 1, "units": 2, "safe": 0, "needHelp": 0 }],
  "pagination": { "page": 1, "limit": 20, "total": 2, "totalPages": 1 }
}
```

Guards always get masked contacts (module 16). Errors: `404 EMERGENCY_NOT_FOUND`.

**POST `/gate/emergency-broadcasts/:id/responses`** — suspended allow, **`Idempotency-Key` required** (= the outbox `clientEventId`; missing
→ `400`). Body `{ status: 'SAFE' | 'NEED_HELP', unitId: int (required at the gate; an occupied flat in the alert audience), peopleCount?:
1–20, note?: ≤ 300 (NEED_HELP from the gate needs ≥ 5 characters) }` → `201`:

```json
{
  "responseId": 501,
  "status": "SAFE",
  "peopleCount": 3,
  "respondedAt": "…",
  "counts": { "safe": 4, "needHelp": 1 }
}
```

Same key + body → the first answer with `Idempotent-Replay: true`; same key, other body → `409 IDEMPOTENCY_KEY_REUSED`; while the first
runs → `409 REQUEST_IN_PROGRESS` (retry in 1 s). A newer answer for the same flat replaces the older one (latest wins). Errors: `422
EMERGENCY_UNIT_REQUIRED` (no or wrong flat), `422 EMERGENCY_RESPONSES_DISABLED`, `409 EMERGENCY_NOT_ACTIVE` (ended: drop the item), `400`
(NEED_HELP note), `404 EMERGENCY_NOT_FOUND`.

### 10.5 F13 Patrol (module 17; spec 17 8.6; Premium `visitor.guard_patrolling_with_qr_checkpoints`)

Hide the Patrol tile when `GET /gate/console/config` `features.patrol` is false (every patrol route answers `402 FEATURE_NOT_IN_PLAN`, a
`PATROL_SCAN` item is `REJECTED FEATURE_NOT_IN_PLAN`). Permissions: `gate.patrol.view` (list), `gate.patrol.create` (writes).

**GET `/gate/patrol/rounds`** — `data` = array of rounds whose `scheduledStart` is within the last or next 12 hours (any status), oldest
first; cache it for offline scans (BR-27-50):

```json
{
  "id": 801,
  "planKey": "night",
  "planName": "Night round",
  "scheduledStart": "…",
  "windowEnd": "…",
  "ordered": false,
  "checkpointIds": [11, 12],
  "expectedCount": 2,
  "scannedCount": 0,
  "validScanCount": 0,
  "status": "SCHEDULED",
  "startedAt": null,
  "startedByUserId": null,
  "startedByName": null,
  "completedAt": null,
  "closedAt": null,
  "missedCheckpointIds": null,
  "version": 1,
  "checkpoints": [
    { "id": 11, "name": "Water tank", "sortOrder": 0, "instructions": null, "scanned": false, "valid": false }
  ]
}
```

`status`: `SCHEDULED`, `IN_PROGRESS` (scans accepted), `COMPLETED`, `PARTIAL`, `MISSED` (closed: scans are `ROUND_CLOSED`). The list carries
no checkpoint token (open item, spec 27 section 17): offline rows show "Scan saved. Name appears after sync" and count by distinct token.

**POST `/gate/patrol/rounds`** (ad hoc, online only; `Idempotency-Key` required) — body `{ clientEventId, checkpointIds?: int[] (1–50,
active; default every active checkpoint) }` → `201` round (IN_PROGRESS, 60-minute window). Errors `422 CHECKPOINT_NOT_ACTIVE`, `422
BUSINESS_RULE_FAILED` (no active checkpoint). **POST `/gate/patrol/rounds/:id/start`** — body `{ clientEventId? }` → `200` round; `409
ROUND_CLOSED` outside `[scheduledStart, windowEnd]` or when the round is no longer SCHEDULED, `404 ROUND_NOT_FOUND`. A first scan also starts a
SCHEDULED round, so start is optional.

**POST `/gate/patrol/scans`** and batch `PATROL_SCAN` (payload = this body without `clientEventId` / `deviceRecordedAt`, which come from the
event):

| Field                   | Type    | Rule                                                                                                                          |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `clientEventId`         | string  | required (online body)                                                                                                        |
| `deviceRecordedAt`      | ISO     | optional online                                                                                                               |
| `roundId`               | int     | a round of the society                                                                                                        |
| `method`                | string  | `QR` or `NFC`                                                                                                                 |
| `token`                 | string  | QR: the 16 letters/digits after `https://gate.societyapp.in/cp/` (strip the prefix); NFC: the tag serial, hex 8–32 (any case) |
| `scannedAt`             | ISO     | corrected time; not more than 5 minutes ahead or 72 hours back                                                                |
| `latitude`, `longitude` | number  | optional, both or neither (one-shot `getCurrentPosition`; leave out on refusal or timeout)                                    |
| `accuracyMeters`        | int     | optional, 0–5000                                                                                                              |
| `observation`           | string  | `ALL_OK` (default), `LIGHT_NOT_WORKING`, `DOOR_OPEN`, `WATER_LEAK`, `SUSPICIOUS_PERSON`, `FIRE_HAZARD`, `OTHER`               |
| `note`                  | string  | optional, ≤ 300; 3+ characters when `observation` is `OTHER`                                                                  |
| `photoFileId`           | int     | optional, a `SECURITY_EVIDENCE` file (media queue upload first)                                                               |
| `createIncident`        | boolean | optional; only with an observation other than `ALL_OK` (creates a MEDIUM incident, source PATROL)                             |

`201` (new) or `200` (`duplicate: true`: same `clientEventId`, or the checkpoint was already scanned in this round — the first scan comes back):

```json
{
  "scan": {
    "id": 5001,
    "checkpointId": 11,
    "isValid": true,
    "invalidReason": null,
    "distanceMeters": 12,
    "outOfOrder": false
  },
  "round": { "id": 801, "status": "IN_PROGRESS", "validScanCount": 1, "expectedCount": 2 },
  "incidentId": null,
  "duplicate": false
}
```

`invalidReason` (scan stored but not counted): `OUT_OF_WINDOW`, `TOO_FAR`, `LOW_ACCURACY`, `CLOCK_SKEW`. Errors: `404 ROUND_NOT_FOUND`, `409
ROUND_CLOSED` (failure queue "Scan too late"), `422 CHECKPOINT_TOKEN_INVALID`, `422 CHECKPOINT_NOT_IN_ROUND`, `409 CLIENT_EVENT_CONFLICT`
(same id, other round / method / observation), `422 FILE_NOT_LINKABLE`.

### 10.6 F14 Incident (module 17; spec 17 8.9; `visitor.incident_reports`)

**POST `/gate/incidents`** — `gate.patrol.create`, suspended allow, **`Idempotency-Key` required** (send the `clientEventId`); batch
`INCIDENT_CREATE` carries the same body (without `clientEventId` / `deviceRecordedAt`).

| Field                             | Type               | Rule                                                                                                                            |
| --------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `title`                           | string             | 5–150                                                                                                                           |
| `category`                        | string             | `THEFT`, `TRESPASS`, `FIGHT`, `DAMAGE`, `FIRE`, `MEDICAL`, `SUSPICIOUS_ACTIVITY`, `LOST_FOUND`, `SAFETY_HAZARD`, `OTHER`        |
| `severity`                        | string             | `LOW`, `MEDIUM` (default), `HIGH`, `CRITICAL` (HIGH and CRITICAL notify `security.incidents.edit` holders)                      |
| `description`                     | string             | 10–4000                                                                                                                         |
| `occurredAt`                      | ISO                | not more than 5 minutes ahead, not more than 30 days back                                                                       |
| `locationNodeId` / `locationText` | int / string 0–150 | one of them required                                                                                                            |
| `involvedUnitIds`                 | int[]              | 0–10 flats of the society                                                                                                       |
| `fileIds`                         | int[]              | 0–5 files of purpose `SECURITY_EVIDENCE` (dev upload: `POST /dev/files?…&purpose=SECURITY_EVIDENCE`, JPEG/PNG/WebP ≤ 5 MB, D20) |
| `clientEventId`                   | string             | required                                                                                                                        |
| `deviceRecordedAt`                | ISO                | optional                                                                                                                        |

`201` with the incident plus `duplicate` (`200` with `duplicate: true` when the same `clientEventId` comes with a new key; the same key replays
the first `201` with `Idempotent-Replay: true`):

```json
{
  "id": 71,
  "title": "Blocked visitor was let in",
  "category": "TRESPASS",
  "severity": "HIGH",
  "description": "…",
  "occurredAt": "…",
  "locationNodeId": 5,
  "locationName": "Main Gate",
  "locationText": null,
  "involvedUnitIds": [41],
  "involvedUnits": [{ "id": 41, "label": "A-101" }],
  "source": "GUARD",
  "sosAlertId": null,
  "status": "OPEN",
  "reportedByUserId": 77,
  "reportedByName": "Pradeep Singh",
  "assignedToUserId": null,
  "assignedToName": null,
  "actionNote": null,
  "closureNote": null,
  "closedAt": null,
  "closedByName": null,
  "helpdeskTicketId": null,
  "fileCount": 1,
  "files": [{ "fileId": 9, "url": "/api/v1/dev/files/9", "name": "Evidence 1" }],
  "version": 1,
  "createdAt": "…",
  "updatedAt": "…",
  "duplicate": false
}
```

Errors: `422 LOCATION_INVALID`, `404 UNIT_NOT_FOUND`, `422 FILE_NOT_LINKABLE` (not an evidence file, or already linked), `422
BUSINESS_RULE_FAILED` (`occurredAt` out of range, no place). The 5.9 one-tap offers queue `INCIDENT_CREATE` with: blacklisted walk-in →
`category: 'TRESPASS'`, severity `HIGH` suggested, title "Blocked visitor was let in"; resident denied → `category: 'OTHER'`, `severity:
'MEDIUM'`, title "Offline entry after resident denied", flat and visitor name in `description`; `APPROVAL_WINDOW_PASSED` (5.9 "Report incident"; the
spec names no category) → suggest the same `OTHER` / `MEDIUM` form for the guard to edit.
Both offers need `visitor.incident_reports` (else hide the button).

### 10.7 Realtime the console would listen to (8.10) and polling

There is no socket client on the console yet, so it polls. What the server already emits to `society:<id>:gate` (after commit), for when a
socket client is added:

| Event                                                       | Emitted by                                          | Payload (only a refetch trigger)                                                                              | Console action                                       |
| ----------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `sos.raised`                                                | raise, every escalation (17)                        | the `GET /gate/sos/active` item **without** `raisedByMobile` and the 27.6 extras                              | refetch `/gate/sos/active`, SOS takeover             |
| `sos.updated`                                               | acknowledge, responder status, resolve, cancel (17) | same                                                                                                          | refetch; stop the alarm when the alert left the list |
| `emergency.started`, `emergency.updated`, `emergency.ended` | start, update / re-alert, resolve / cancel (16)     | `{ id, type, status, isDrill, version }`                                                                      | refetch `/gate/emergency-broadcasts/active`          |
| `emergency.response`                                        | each roll-call answer (16)                          | `{ broadcastId, responseId, status, safeCount, helpCount }` (attend: `{ broadcastId, responseId, attended }`) | refetch roll-call when open                          |
| `gate.patrol.updated`                                       | round start, scan, close (17)                       | `{ roundId, status, validScanCount, expectedCount }`                                                          | refetch rounds                                       |

`gate.incident.created` goes to the admin room only. Polling while ONLINE or DEGRADED and the console is visible (decisions D21):

| Data                                           | Interval                                  | Also on                                    |
| ---------------------------------------------- | ----------------------------------------- | ------------------------------------------ |
| `GET /gate/sos/active`                         | 10 s (5 s while an SOS is open on screen) | start, shift login, after every SOS action |
| `GET /gate/emergency-broadcasts/active`        | 15 s                                      | start, shift login, back ONLINE            |
| `GET /gate/emergency-broadcasts/:id/roll-call` | 10 s while the roll-call screen is open   | after each answer                          |
| `GET /gate/patrol/rounds`                      | 300 s (BR-27-50)                          | opening Patrol, after an ad-hoc round      |
| `GET /gate/sos/:sosId/emergency-profiles`      | once per SOS card open; manual refresh    | —                                          |

### 10.8 Decisions and open points

- **D21** Polling intervals of 10.7 (spec 27 gives only the patrol interval). Change them in the FE if the load is too high.
- **D22** An offline `SOS_RAISE` deduped onto an open SOS (BR-17-40) is `APPLIED` (5.9). Its `clientEventId` is not stored, so the same event
  in a different batch after that SOS closed would raise a new alert; the engine never resends an applied item, and a resend of the same
  batch is answered from the stored batch.
- **D23** The emergency profiles route is called only for an SOS with a flat (`unitId` not null); for a place SOS it answers `404
SOS_NOT_FOUND` (module 09 behaviour, unchanged).
- **D24** Module 16's three gate emergency routes now need the device cookie (spec 27 2.1). Spec 16 lists them without it; the 27.5 audit
  had left them open. The module 16 test helper (`commWorld().guard`) signs in with a paired device.
- `SOS_ACK` for an SOS another guard acknowledged online first is `REJECTED SOS_ALREADY_ACKNOWLEDGED` (BR-27-51: the alert cannot arrive
  offline, so this only follows a lost answer of someone else's acknowledge): treat as done in Sync Status.
- Responder status and roll-call answers are not batch event types (spec 8.9): online / lane B only.

Tests for 27.6: `tests/modules/gate-console/safety.test.ts` (route contract table with exact plan keys, 401 without the device on the module
09, 16 and 17 gate routes, `SOS_*` raise / dedupe / replay / `targetClientEventId` / online-then-batch replay, SOS card fields and
`no-store`, emergency profiles live and locked, bad payloads `VALIDATION_FAILED`, SUSPENDED, `INCIDENT_CREATE` with evidence and the 5.9
offers, notifications after commit, patrol 12-hour window, `PATROL_SCAN` applied / duplicate / `ROUND_CLOSED`, emergency active / roll-call
masked / response key replay); module 16 tests (`communication.emergency.test.ts`, `communication.isolation.test.ts`) and module 09
`access.test.ts` sign the guard in with a paired device.

## 11. 27.7 and 27.8 backend: shift records, sync screens, device behaviour (F21, F22, F25, F28 to F31)

Branch `tmp/27-78-be` (from `tmp/27-6-be`). 27.7 and 27.8 are mostly frontend; this section lists every route their screens call, what was
checked, and the two backend changes.

### 11.1 What changed

| Change                                                                                                                                      | Where                                                  | Why                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /gate/shift/login` `pendingHandover` adds `endedAt`, `handoverNote`, `handoverChecklist`, `handoverSnapshot`, `handedToMe` (additive) | module 17 `gate.shifts.service.ts` (`loginShift`)      | US-27-13 / F22: "the incoming guard sees the summary and acknowledges it"; spec 17 8.4.3 gave only `{ fromShiftId, fromGuard }`, and no guard route reads an ended shift |
| `GET /security/sync-batches` adds `data.devices` (D25)                                                                                      | `gate-console.service.ts` (`deviceSyncHealth`), routes | 11.3 banner "a device has not synced for more than 24 hours": the batch list alone cannot tell (a device with nothing queued sends no batches)                           |

Checked and unchanged (already right): the logbook reader `GET /gate/visitors/entries` (7-day window, paging, masking), `POST /gate/shift/end`
(six keys, note, `handoverToUserId`), `POST /gate/shift/handovers/:shiftId/acknowledge` (spec 17 8.4.5, already built), `GET /gate/sync/batches`,
`GET /security/sync-batches/:id` (no personal data), `GET /gate/console/config` (`settings`, `app`), the module 08 settings route for
`console.*`, `gate.device_clock_wrong` (sent from the batch, section 5).

### 11.2 F21 Gate Logbook

Server part: `GET /gate/visitors/entries` (module 17 8.5.3; `gate.visitors.view`, `visitor.walk_in_with_resident_approval`). Local part: the
`logbook` store (7.3) holds the console's own events (deliveries, staff, keys, patrol, ...). Spec 11.2 names only this server route, so no
other server reader was added: deliveries, staff and other events appear in the logbook from the local store only.

| Query                                      | Value for the logbook                                                                                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                   | **send all eight**: `WAITING,APPROVED,DENIED,TIMED_OUT,CANCELLED,INSIDE,EXITED,AUTO_EXITED` (the default is the open four, for Inside Now)                     |
| `from`, `to`                               | ISO with offset; optional. `from` older than 7 days → `422 BUSINESS_RULE_FAILED` (`errors[0].field = "from"`); without `from` the server floor is now − 7 days |
| `page`, `limit`                            | `page` ≥ 1, `limit` 1–100 (default 20); `sortBy` `createdAt` (default) or `checkedInAt`, `sortOrder` `desc` (default)                                          |
| `q`, `visitorType`, `unitId`, `gateNodeId` | optional filters (`q` 2–50: visitor name, last 4 mobile digits, flat label)                                                                                    |

Answer: module 17 `EntryDto[]` + top-level `pagination { page, limit, total, totalPages }`. A guard gets `mobileMasked` (`98XXXXX678`) and
never `mobile` (BR-17-59, BR-27-67). Local `logbook` ids are `entry:<id>` for these rows (7.3).

### 11.3 F22 Shift Handover (module 17)

1. Picker of the next guard: `GET /gate/shift/guards` (device cookie; the tiles of the shift login: `{ userId, name, hasPin, pinLocked,
rosteredNow, … }`). Leave `handoverToUserId` out for "any guard of the next shift".
2. `POST /gate/shift/end` (`gate.visitors.view`, `visitor.shift_handover_log`, suspended allow):

```json
{
  "checklist": {
    "gateKeys": true,
    "keyRegisterChecked": true,
    "cctvWorking": false,
    "torchCharged": true,
    "barrierWorking": true,
    "tabletOnCharger": true
  },
  "note": "Barrier motor slow",
  "handoverToUserId": 91,
  "clientEventId": "6f9c2a1e-…",
  "deviceRecordedAt": "2026-11-01T04:20:00.000Z"
}
```

`checklist` must have exactly these six booleans (unknown key → `400`; a missing key → `422 HANDOVER_CHECKLIST_INCOMPLETE`); `note` 0–1000;
`handoverToUserId` another eligible guard (`422 GUARD_NOT_ELIGIBLE`). Answer `200 { shiftId, endedAt, handoverSnapshot: { insideCount,
waitingCount, deliveriesAtGate, openIncidents, keysOut } }`. Second call `404 SHIFT_NOT_FOUND` (treat as done, section 6). Then
`POST /auth/logout` (BR-27-6). Offline: lane B item (BR-27-7). 3. Incoming guard: `POST /gate/shift/login` answers `pendingHandover` (or `null`):

```json
{
  "pendingHandover": {
    "fromShiftId": 605,
    "fromGuard": "Pradeep Singh",
    "endedAt": "2026-11-01T04:30:00.000Z",
    "handoverNote": "Barrier motor slow",
    "handoverChecklist": {
      "gateKeys": true,
      "keyRegisterChecked": true,
      "cctvWorking": false,
      "torchCharged": true,
      "barrierWorking": true,
      "tabletOnCharger": true
    },
    "handoverSnapshot": {
      "insideCount": 3,
      "waitingCount": 0,
      "deliveriesAtGate": 5,
      "openIncidents": 1,
      "keysOut": 2
    },
    "handedToMe": true
  }
}
```

It is the newest shift of another guard at the same gate, ended by `HANDOVER` or `LOGOUT` in the last 12 hours, not acknowledged, handed to
this guard or to nobody (`handedToMe: false`). Keep it in memory (or the encrypted cache) for the Handover summary card; it is not re-readable
later. 4. `POST /gate/shift/handovers/:shiftId/acknowledge` body `{ note?: 0–300 }` → `200` the shift (module 17 shift DTO with
`handoverAcknowledgedAt`, `handoverAcknowledgedByName`, `handoverNote`, …). `403 PERMISSION_DENIED` (not the incoming guard), `404
SHIFT_NOT_FOUND`, `409 INVALID_STATE` (already acknowledged, not ended or older than 12 hours: hide the card).

### 11.4 F25 Sync Status, Failure Queue, admin Sync health

- Sync Status: local counts plus `GET /gate/sync/batches` (3.4). Failure Queue: local only (BR-27-31); no server route.
- Admin Security › Sync health (`(admin)`, `security.guards.view`): `GET /security/sync-batches` (3.5) for the table, filters and the four
  tiles (`summary.batches`, `summary.events`, `summary.rejected`, `summary.oldestPendingAgeHours`), `GET /security/sync-batches/:id` (3.6)
  for the drawer (`resultSummary[]` = `{ i, clientEventId, type, status, entityType, entityId, code }`; no payload, visitor name, mobile or
  code). Deep link from `gate.sync_rejected`: `/security?tab=sync&batchId=<id>` → open the tab and the drawer of that id.
- Banner data, `data.devices` of the list (always every ACTIVE device of the society, whatever the filters; REVOKED and PENDING_PAIRING
  devices are left out):

```json
{
  "devices": [
    {
      "deviceId": 14,
      "deviceName": "Main Gate tablet",
      "appVersion": "1.4.0",
      "lastSeenAt": "2026-11-01T01:30:00.000Z",
      "pendingQueueSize": 0,
      "lastBatchAt": "2026-11-01T02:30:00.000Z",
      "lastSyncedAt": "2026-11-01T02:30:00.000Z",
      "notSynced": false
    }
  ]
}
```

Show the banner for each row with `notSynced: true` ("<deviceName> has not synced for more than 24 hours", with `lastSyncedAt` or "never").

### 11.5 F28 to F31: config, settings, emergency contacts, updates

- `GET /gate/console/config` (3.3) gives everything the Settings, Emergency Contacts and Update screens need: `settings.idleLockSeconds`,
  `offlineMaxHours`, `requireFullscreen`, `emergencyContacts[] { label, number }`, and `app { minAppVersion, latestAppVersion }`
  (BR-27-66: running version < `minAppVersion` → blocking Update card, SOS usable; < `latestAppVersion` → blue "Update available"). The
  running version goes in every heartbeat (`POST /gate/devices/heartbeat { appVersion, pendingQueueSize, oldestQueuedAt? }`) and batch.
- Languages, themes, text size, sound, wake lock, battery, performance and accessibility are client only: no server route. The shift login
  `language` (en, hi, mr, gu) is accepted by `POST /gate/shift/login`.
- Admin editing of `console.*` (Security screen): the module 08 settings route, not a new one.
  - Read: `GET /society/settings?namespace=console` (any of the registry view permissions at the route; per key `security.guards.view`) →
    `{ items: [{ key, namespace, type, value, default, isDefault, version, canEdit, requiresStepUp, requiresReason, editVia, rules,
description }] }` with the four `console.*` keys. Hide Save when `canEdit` is false.
  - Save: `PATCH /society/settings` `{ changes: [{ key: "console.idleLockSeconds", value: 300, version: 0 }, …] }` (1–30 changes; per key
    `security.guards.edit`, else `403 PERMISSION_DENIED`; out of range → `400 SETTING_VALUE_INVALID` with `errors[].field` = the key;
    an old `version` → `409 STALE_VERSION`). Answer `{ items: [...] }` (the saved views with new versions). The console sees the change at
    its next config call (start, shift login, every 10 minutes).
  - Roles with `security.guards.edit`: chairman, security_supervisor (and custom roles). Ranges (2.3): idle 30–900, offline hours 12–72,
    contacts 0–8 `{ label 2–40, number ^[0-9]{3,12}$ }`.
- `gate.device_clock_wrong`: spec 10 triggers it from a batch's `clockOffsetMs` (above 10 minutes, once a day per device), which is built
  (section 5, test in `sync.batch.test.ts`). The heartbeat has no clock field in spec 17 8.3.2, so a device with nothing queued is not checked;
  the console shows its own "Clock wrong" banner from the config `serverTime` (BR-27-43).

### 11.6 Shapes for the FE

| Screen                               | Route                                                                | Request                                                                         | Answer `data`                                      |
| ------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| Gate Logbook                         | `GET /gate/visitors/entries`                                         | `status=<all 8>&page&limit&from?&to?`                                           | `EntryDto[]` (+ `pagination`), `mobileMasked` only |
| Shift Handover: picker               | `GET /gate/shift/guards`                                             | —                                                                               | guard tiles                                        |
| Shift Handover: end                  | `POST /gate/shift/end`                                               | `{ checklist{6}, note?, handoverToUserId?, clientEventId?, deviceRecordedAt? }` | `{ shiftId, endedAt, handoverSnapshot }`           |
| Handover summary                     | `POST /gate/shift/login`                                             | `{ userId, pin, language?, takeOver? }`                                         | `{ shift, me, pendingHandover \| null }` (11.3)    |
| Handover acknowledge                 | `POST /gate/shift/handovers/:shiftId/acknowledge`                    | `{ note? }`                                                                     | shift DTO                                          |
| Sync Status                          | `GET /gate/sync/batches`                                             | `status?&page&limit≤50`                                                         | batch rows (3.4) + `pagination`                    |
| Sync health table / tiles            | `GET /security/sync-batches`                                         | 3.5 filters                                                                     | `{ items, summary, devices }` + `pagination`       |
| Sync health drawer                   | `GET /security/sync-batches/:id`                                     | —                                                                               | 3.6                                                |
| Settings, Emergency Contacts, Update | `GET /gate/console/config`                                           | —                                                                               | 3.3 (`settings`, `app`)                            |
| Admin console settings               | `GET /society/settings?namespace=console`, `PATCH /society/settings` | `{ changes: [{ key, value, version }] }`                                        | `{ items: SettingView[] }`                         |

### 11.7 Decisions

- **D25** Sync health "not synced": `lastSyncedAt` = the later of the newest `COMPLETED` / `PARTIAL` batch (`FAILED` and `PROCESSING` do not
  count) and the last heartbeat that reported `pendingQueueSize = 0`; `notSynced` = `lastSyncedAt` (or `pairedAt` when never synced) older
  than 24 hours. Spec 11.3 does not define "synced"; this reads only existing columns (no migration).
- **D26** `pendingHandover` is enriched in the login answer instead of a new `GET` route (spec 17 has none). Spec 17 owns the route; the change
  is additive and noted in the module 17 README.

Tests: `tests/modules/gate-console/records.test.ts` (logbook statuses, paging, 7-day floor and 422, masking; handover end, enriched
`pendingHandover`, acknowledge, re-login without a pending handover, any-guard handover; `data.devices` per device with filters ignored,
REVOKED and foreign devices left out; drawer without personal data; `console.*` read and save by a security supervisor, range, stale
version, guard 403, config reflects the values).
