# Module 17 · Visitors, gate and security (backend, folder `gate`)

Spec: `Society_Management_Build_Modules/Markdown_for_AI/17_Visitors_Gate_Security.md`. This README is the contract between the
**foundation** (17.0, branch `tmp/17-prep-be`) and the **four parts** that fill the module in parallel worktrees (17.1 to 17.4).
Built on top of module 16 (the REAL `notify()` and `emergency.startFromSos`). Same layout as modules 15 and 16.

## What the foundation provides (do not rebuild it)

| Area       | File                                                                                                                                                                                                               | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tables     | `migrations/20261122000100 … 001500`                                                                                                                                                                               | the 14 tables of 7.1 to 7.14 in the section 7 order, every CHECK, generated "active key" column and index; step 15 adds the cross keys (`fk_incident_sos`, `fk_sos_incident`, `fk_incident_ticket` → module 15 `tickets`, `fk_emergency_sos` on module 16's `emergency_broadcasts`). Photo columns have no FK (module 01 owns `files`, as `users.photoFileId`). Never edit; add a migration.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Models     | `src/models/{visitor,visitor-pass,guard-device,blacklist-entry,visitor-entry,delivery,guard-shift,patrol-checkpoint,patrol-round,security-incident,patrol-scan,sos-alert,access-card,key-register-entry}.model.ts` | registered in `models/index.ts` with the 7.x associations. Generated columns are not mapped. `PatrolScan` is append-only (no `updatedAt`, hooks throw on update and destroy). DECIMAL columns come back as strings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Constants  | `gate.constants.ts`                                                                                                                                                                                                | `PERM`, `ENT`, `LIMIT`, `SETTING`, `ENTITY`, `JOBS` + `JOB_TAG`, every enum, `HANDOVER_CHECKLIST_KEYS`, `GATE_EVENT_TYPES`, `FILE_PURPOSE`, `LIMITS` (numbers of section 5), `AUDIT` (9.2), `RT` + rooms (9.3), `NOTIFY` (section 10 keys), `ERR` (all section 12 codes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Types      | `gate.types.ts`                                                                                                                                                                                                    | `GuardPin`, `HandoverSnapshot`, `PatrolPlan`, `GateSite`, `OfflineMeta`, `WalkInInput/Result`, `EntryDto`, `PassFacts`, `PassCheck`, `QrPayload`, `BlacklistMatch`, delivery, SOS, incident inputs, `ScanFacts`, `GateEvent`, `GateEventResult`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Crypto     | `gate.crypto.ts`                                                                                                                                                                                                   | `normaliseMobile`, `maskMobile`, `normaliseVehicle`, `mobileHash` (BR-17-14), `passCodeHash`, `deliveryCodeHash`, `encryptCode`/`decryptCode` (AES-GCM), pairing code (`newPairingCode`, `normalisePairingCode`, `formatPairingCode`, `pairingCodeHash`), device token, PIN (`isPinStrongEnough`, `hashPin`, `verifyPin`), Ed25519 QR (`signQr`, `verifyQr`, `passPublicKey`, `newQrNonce`), `offlineSalt`/`offlineHash`, `newScanToken`. Env `GATE_CODE_KEY` and `GATE_PASS_SIGNING_KEY` are required in production only (dev/test use built-in keys, no `.env` change).                                                                                                                                                                                                                                  |
| State      | `gate.state.ts`                                                                                                                                                                                                    | PURE machines 6.1 to 6.9: `entryMachine`, `passMachine`, `deliveryMachine`, `deviceMachine`, `shiftMachine`, `roundMachine` (409 `ROUND_CLOSED`), `sosMachine` + `assertSosAcknowledge`, `incidentMachine` + `incidentActionFor`, `cardMachine`, `keyMachine`, `nextDepositStatus`, `exitDecision` (BR-17-23). Each has `assert(from, action)` (409 `INVALID_STATE`), `can`, `actionsFrom`.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Rules      | `gate.rules.ts`                                                                                                                                                                                                    | PURE section 5 rules (every function takes `now`): local time helpers (IST), weekday mask, `admitPlan` (BR-17-17), `residentDecisionCheck` (BR-17-19), resend / check-in / overstay / auto-exit guards, `assertHistoryRange` (BR-17-27), `deviceTime` (8.2, BR-17-58), `assertPassWindow`, `passValidNow` + `passCheckError` + `nextRecurringWindow` + `afterAdmit` (BR-17-28 to 32), `collectDecision`, `deliveryReminderDue` (BR-17-35, 36), PIN lock (BR-17-7), `pickRosteredShift`, `assertShiftTimes`, `shiftsOverlap`, `missingChecklistKeys`, `shiftWatch` (BR-17-9 to 12), `haversineMeters`, `scanValidity`, `outOfOrder`, `roundAfterScan`, `roundCloseOutcome`, `assertPlanWindows`, `plannedRounds` (BR-17-47 to 49), `sosUnitFor`, `sosEscalation`, incidents, cards/keys, blacklist identity |
| Shared     | `gate.shared.ts`                                                                                                                                                                                                   | `societyIdOf`, `societyCtx(societyId)` (system ctx for jobs), `lockRow` (404 entity code + `STALE_VERSION`), `gateSettings(societyId)` (all `visitors.*` settings), `activeUnit`, `unitLabels`, `nodeNames`, `userNames`, `assertGateNode` (`GATE_INVALID`), `assertLocationNode` (`LOCATION_INVALID`), `defaultGateNode`, `emitAfterCommit`, `notifyAfterCommit` (real module 16 `notify`), `touchReports`, `softHook`, `replayOf` (BR-17-57 duplicate / `CLIENT_EVENT_CONFLICT`), `gateTx` + `deferFail` (commit-then-fail, see below), `notImplemented`                                                                                                                                                                                                                                                 |
| Ports      | `gate.ports.ts`                                                                                                                                                                                                    | `gatePorts()` placeholders: `files` (01: link, downloadUrl, deleteForRetention, purposes `VISITOR_PHOTO`, `SECURITY_EVIDENCE`), `parking` (19), `staff` (20), `vendors` (21), `reportsCache` (24), `residentApp` (25: pass share URL), `gateConsole` (27); `setGatePorts`, `gatePortCalls`, production guard on `files`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Templates  | `gate.notify.templates.ts`                                                                                                                                                                                         | the 24 `gate.*` templates of section 10 as real `TemplateDefinition`s registered in module 16 (`registerTemplates('17', …)`, replaces the future metadata)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Middleware | `gate.middleware.ts`                                                                                                                                                                                               | `gateDevice()` (BR-17-1, after `societyMiddleware`) and `gateDevice({ sessionless: true })` (pair is NOT behind it; `shift/guards`, `shift/login`: takes the society from the device row and applies the module 05 state guard); `deviceOf(res)`, `siteOf(res)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Core       | `gate.visitors.core.ts`, `gate.passes.core.ts`, `gate.blacklist.core.ts`, `gate.deliveries.core.ts`, `gate.sos.core.ts`, `gate.incidents.core.ts`, `gate.guards.core.ts`, `gate.dto.ts`                            | see "Core API"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Events     | `gate.events.ts`                                                                                                                                                                                                   | `gateEvents.apply` (8.12.3) with a handler registry: the foundation registers the visitor, pass, delivery, SOS and incident handlers; 17.1 adds `PATROL_SCAN`, 17.4 adds `KEY_ISSUE`, `KEY_RETURN` with `registerGateEventHandler(type, fn)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Public     | `gate.public.ts`                                                                                                                                                                                                   | 8.15: `sos`, `guardDevices`, `guardShifts`, `guards`, `blacklist`, `visitorEntries`, `accessCards`, `gateEvents`, `gateReports`, `gateStats` (real where the core exists, `501 NOT_IMPLEMENTED_IN_FOUNDATION` stubs for part-owned ones), `registerGate()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Wiring     | `registerGate()` in `server.ts`, `worker.ts`, `scripts/seed.ts`                                                                                                                                                    | port guard, export provider, purge handler (order 140), queue `gate` + `gate.jobs.ts`, module 05 `guardDevices` port, module 09 `sos.getActive` port, module 08 unit guard (`UNIT_HAS_OPEN_CARDS`), module 13 `deposits.registerOwner('access_card' / 'key_register_entry')` (bodies are 17.4), `registerUsageProvider('limit.guard_devices')`, templates                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Seed       | `gate.seed.ts`, `seeders/gate.ts`                                                                                                                                                                                  | 7.16 demo data (`GATE_SEEDERS`); devices with tokens printed in development only; guard PIN `2580`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Exports    | `gate.exports.ts`, `gate.purge.ts`                                                                                                                                                                                 | module 05 contract for the 14 tables (masked mobiles, no hashes, ciphertexts, PINs or tokens)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Tests      | `tests/modules/gate/`, `tests/helpers/gate.ts`                                                                                                                                                                     | pure state and rules, crypto, core (walk-in, decisions, passes, deliveries, SOS, blacklist), public, exports/purge; `gateWorld()` helper                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Settings 7.15 already exist in module 08's registry (`visitors.*`, including `visitors.patrolPlans` with `editVia: 'MODULE17'`); permissions (section 2.1) in
module 03; entitlements and `limit.guard_devices` in module 04; deposit kinds `ACCESS_CARD`, `KEY` in module 13; charge head `ACCESS_CARD_FEE` in module 11.

## Core API (call these; never write entry, pass, delivery or SOS status columns yourself)

Every write takes the caller's transaction `t`, locks its row `FOR UPDATE`, writes the 9.2 audit row in `t`, and queues notifications, realtime and
jobs with `t.afterCommit` (BR-17-62). `site: GateSite = { deviceId, gateNodeId }` comes from `siteOf(res)` on gate routes and is `{ deviceId: null,
gateNodeId: null }` for admin and resident callers. Gate writes accept `OfflineMeta` (`clientEventId`, `deviceRecordedAt`; BR-17-57, BR-17-58).

**Commit-then-fail.** A few rules must persist something and still answer an error (blacklist hit counter BR-17-16, approval time-out BR-17-19, wrong
delivery code BR-17-35). Those functions return `deferFail(error)` instead of throwing; run them through `gateTx(t => …)` which commits and then throws
the error (module 27's `gateEvents.apply` turns it into `REJECTED`).

- Visitors (`gate.visitors.core.ts`): `createWalkIn(ctx, site, input, t)` (8.5.2, BR-17-14 to 18, 24, blacklist, groupKey, replay) →
  `WalkInResult | Deferred`; `decideByResident(ctx, entryId, { decision, reason, source }, t)` (BR-17-19) → `EntryDto | Deferred`;
  `recordGuardDecision(ctx, site, entryId, { decision, decidedByName, decisionNote }, t)` (BR-17-21); `resendApproval`, `cancelEntry`, `checkInEntry`
  (BR-17-22), `exitEntry(ctx, site, entryId, { reason?, admin? }, t)` (BR-17-23, idempotent), `attachEntryPhoto` (BR-17-24), `timeOutEntry(entryId)` (job),
  `upsertVisitor`, `lockEntry`.
- DTOs (`gate.dto.ts`): `entryDtos(societyId, rows, { viewer: 'GATE' | 'ADMIN' | 'RESIDENT', unmasked })` (8.2 `EntryDto`; `/me` drops `watchlist` and
  `syncConflict`), `passDto`, `deliveryDto`, `sosDto`.
- Passes (`gate.passes.core.ts`): `createPass(ctx, input, { admin }, t)` (BR-17-28 to 30; code with collision retry, QR token, share URL, feature checks
  for RECURRING, group and SOCIETY host) → pass with `code`, `qrToken`, `shareUrl`; `resolvePass(societyId, { code | qrToken })` (BR-17-31 `PASS_INVALID`
  uniformly); `verifyPass(ctx, input)` (8.5.5, no side effects); `admitPass(ctx, site, input, t)` (8.5.6, BR-17-32, BR-17-58 offline conflicts) →
  `{ entry, pass } | Deferred`; `cancelPass(ctx, passId, { reason, version, admin }, t)`; `regenerateCode(ctx, passId, version, t)`; `passSecrets(pass)`
  (decrypted code + QR token for the host). `shareUrl` = `<RESIDENT_APP_URL, else the my.* origin of APP_ORIGINS>/p/<qrToken>` (module 25).
- Public pass page (module 25): `GET /public/passes/:token` (no sign-in, `publicRoute()`, 30 per minute per IP, `Cache-Control: no-store`) →
  `{ societyName, visitorName, passType, status (ACTIVE | USED | CANCELLED | EXPIRED; an ACTIVE pass past its expiry reads EXPIRED), validFrom,
validUntil, startDate, endDate, daysOfWeek (day names | null), windowStart, windowEnd ('HH:MM' | null), validText, guestCount, code, qrToken }`;
  `code` and `qrToken` are null unless ACTIVE. Forged, unknown, rotated (new code) tokens and CLOSED societies: `404 PASS_NOT_FOUND`; malformed
  token: `400 VALIDATION_FAILED`. No ids, mobiles, flat or host name.
- Blacklist (`gate.blacklist.core.ts`): `matchBlacklist(societyId, { mobile, vehicleNumber, name })` (BR-17-16, honours `visitor.blacklist_watchlist`),
  `checkBlock(...)` (8.15 `blacklist.check`), `recordHit(ctx, site, entryId, t)` (counter, audit `gate.blacklist.hit`, alert after commit), `addForStaff`,
  `lift` (8.15 for module 20). The admin CRUD routes are 17.3.
- Deliveries (`gate.deliveries.core.ts`): `receiveDelivery(ctx, site, input, t)` (BR-17-34), `collectDelivery(ctx, site, id, input, t)` (BR-17-35) →
  result `| Deferred`, `returnDelivery(ctx, id, { reason, version? }, t)` (BR-17-37), `allowHandover(ctx, id, collectorName, t)`, `deliveryCode(row)`.
- SOS (`gate.sos.core.ts`): `raiseSos(ctx, opts: { via, site }, input, t)` (BR-17-38 to 41, duplicate per unit, FIRE / `startBroadcast` handoff to module 16
  `emergency.startFromSos` after commit, escalation job), `acknowledgeSos`, `setResponderStatus`, `resolveSos` (optional linked incident), `cancelSos`,
  `escalateSos(sosId)` (job body, BR-17-42), `getActive`, `getActiveForUnit`, `sosRecipients(societyId, sos)`.
- Incidents (`gate.incidents.core.ts`): `createIncident(ctx, input, { source, sosAlertId? }, t)` (8.9 create, BR-17-51 alert, evidence files); the PATCH
  transitions use `incidentMachine` (17.4).
- Guards (`gate.guards.core.ts`): `isOnDuty`, `listOnDuty`, `onDutyUserIds`, `hasGuardPin`, `handoverSnapshot(societyId, gateNodeId)` (BR-17-11),
  `endShiftCore(ctx, shift, endReason, t, extra?)`, `revokeDeviceCore(ctx, device, { reason }, t)` (clears codes and PINs, releases the limit, ends
  shifts, revokes GATE sessions), `revokeAllForSociety`. `assertGuard(societyId, userId, mode)` (BR-17-5: `NOT_A_GUARD` / `GUARD_NOT_ELIGIBLE`).

**Foundation decision on BR-17-1 / 8.13.2:** revoke clears `pairingCodeHash` and `guardPins` but KEEPS `deviceTokenHash`, so the middleware can answer
`401 DEVICE_REVOKED` (T17-16); the token is useless because the row is `REVOKED`. Re-pairing a revoked device is impossible (6.4).

## Response contract the frontend already uses (every part must honour it, or report the difference)

The module 17 admin screens were built from the spec; these shapes are fixed:

- Lists: `data[]` plus top-level `pagination` (the `utils/response` list helper, as every other module).
- Patrol rounds list (`GET /security/patrol-rounds`, 17.1): `data.compliance` `{ rounds, completed, partial, missed, scanPct }` next to the items.
- Entry DTO: `visitor{}` and `entryGate{ id, name }` (`entryDtos` already does this). Detail `timeline[]` items are `{ at, label, byName, note }`.
- `GET /visitors/entries/:id/photo-url` → `{ url }`; `404 PHOTO_NOT_AVAILABLE` when there is no photo (17.3).
- Passes: `daysOfWeek` is sent and returned as day names (`MON` … `SUN`; `passDto` returns names, `daysToMask` stores the mask).
- `GET /visitors/summary` (17.3): `guardsOnDuty[].gate` is a string (the gate name); `openSos[]` items `{ id, category, unitLabel | locationName, createdAt }`.
- Admin create and action routes return the updated record (DTO), not just `{ id }`; `POST /security/guard-shifts` returns an array of shifts.
- Devices list: `gate{ id, name }` (17.1). Checkpoints carry `qrUrl` (17.1).
- Incidents (17.4): `files[{ fileId, url, name }]`, `involvedUnits[{ id, label }]`, `assignedToName`, `reportedByName`, `locationName`.
- Access cards: `zones[{ id, name }]`; key register rows: `overdue` boolean (17.4). Deliveries: `ageHours` (`deliveryDto` has it).
- Guard list in the admin UI: `GET /members?scope=gate&status=ACTIVE` (module 03). Checked: `membersQuery` already accepts `scope=gate`, nothing to add.

Deviations from the spec (known, accepted):

- `POST /security/access-cards` (8.14.1): `paymentOrderId` is always `null` in the `201` response. Module 13 `deposits.request` creates the
  deposit and its invoice in our transaction, but the module 12 payment order only after that transaction commits (it cannot see the
  uncommitted invoice; see `accounts.public.ts`). The admin shares the Pay link from the deposit (`depositId`); the resident pays from the Pay
  list.
- Offline device time (BR-17-58, 8.2): every gate write that takes `deviceRecordedAt` stamps its time with the device time when it is within
  5 minutes of the receive time (in the past up to 72 hours), else with the receive time. Visitor entries also get `syncConflict = CLOCK_SKEW`;
  deliveries, keys and patrol scans have no `syncConflict` column (patrol uses `invalidReason = CLOCK_SKEW`). SOS raise, acknowledge and resolve
  always use the server time (`sos_alerts` has no device-time column; an SOS is acted on live).
- Offline action replays (BR-17-57): decision, check-in, exit, cancel, collect, return, SOS acknowledge / resolve and key return have no row of
  their own, so `gateEvents.apply` finds a replay through the audit row (`after.clientEventId`, looked up within the 72-hour cutoff plus 24 hours
  on `ix_audit_action`) and answers `DUPLICATE` (`REJECTED CLIENT_EVENT_CONFLICT` when the same `clientEventId` names another target, also by
  `targetClientEventId` for visitor entries and keys, or carries another payload: the cores write `after.payloadHash` through `eventMeta(t, id)`).
  The target row is locked before the lookup, and the lookup is repeated outside the transaction snapshot, so two concurrent syncs of one event
  give `APPLIED` + `DUPLICATE`.

## Rules for every part

- Files only with your prefix (below). Foundation files are `gate.{constants,types,crypto,state,rules,shared,ports,dto,middleware,notify.templates,visitors.core,passes.core,blacklist.core,deliveries.core,sos.core,incidents.core,guards.core,events,seed,exports,purge,jobs,public}.ts`.
- Shared files you may touch with **additive lines only**: `src/app.ts` (one `api.use(...)` per mount), this README (tick your part), `seeders/gate.ts` (one entry in
  `GATE_SEEDERS`), `gate.public.ts` (replace the body of the stubs you own; keep the signature), `gate.jobs.ts` (one `register...Jobs()` line),
  `gate.events.ts` (one `registerGateEventHandler` line per event type you own), `src/modules/auth/public.routes.ts` (17.1: the sessionless gate paths),
  the module 05 suspended allow-list (every "Allow" route of 8.1 you own), `tests/helpers/gate.ts` (additive helpers), the tenant-isolation and
  permission-matrix lists in `tests/`.
- Routes: `routeMeta({ suspended: 'allow' })` for Allow rows, `societyMiddleware()`, `gateDevice()` on every `/gate/*` route, `requirePermission(PERM.*)`,
  `requireFeature(ENT.*, { mode: 'read' })` on GET (never on SOS routes), `validate` (strict Zod; secrets `pin`, `code`, `pairingCode`, `qrToken`), `idempotency()`
  on the Idem rows; `auth.requireRecentAuth()` on the Step-up rows; `routeMeta({ noSupportAccess: true })` on the rows of section 13.
- Times from `lib/clock`; audit in the same transaction; notify / realtime / jobs after commit; services take `ctx`, never `req`/`res`. No migration unless a
  column is missing (new file after `20261122001500`).
- Never put a code, PIN, token, hash, ciphertext or full mobile in audit rows, logs or realtime payloads (`maskMobile`).
- Tests in `tests/modules/gate/<part prefix>.*.test.ts` with `gateWorld()`; `setGatePorts()` and `gatePortCalls` for placeholders; run on your own pool
  database only (`--maxWorkers=1`).

## The four parts

### 17.1 devices, shifts and patrol (prefix `gate.devices`, `gate.shifts`, `gate.patrol`)

**Done (17.1, branch `tmp/17-1b-be`).** Routes, jobs (`gate.patrol.jobs.ts`), `PATROL_SCAN` handler, seeder `devices-shifts-patrol` (`gate.patrol.seed.ts`: roster of the next 3 days and the rounds of the next 24 hours on top of the foundation demo). Tests: `gate.devices.test.ts`, `gate.shifts.test.ts`, `gate.patrol.test.ts`. `GET /security/patrol-rounds` answers `data: { items, compliance }` with top-level `pagination`.

Spec 8.3, 8.4, 8.6, 8.13; BR-17-1 to 13, 46 to 50; 6.4 to 6.6. Routes:

- Gate: `POST /gate/devices/pair` (no session, no society; rate limit 10 / 15 min / IP; sets the `sa_gate_device` cookie, BR-17-4), `POST /gate/devices/heartbeat` (allowed while SUSPENDED: keep-alive for the `safety` offline-check job),
  `GET /gate/shift/guards` and `POST /gate/shift/login` (`gateDevice({ sessionless: true })`; login: PIN under the device row lock, BR-17-7, `sessions.issueForUser`
  with `amr ['PIN']`, takeover BR-17-8, roster pick BR-17-9, `staff.recordGuardDuty` IN), `POST /gate/shift/pin` (OTP session), `POST /gate/shift/end` (`endShiftCore`),
  `POST /gate/shift/handovers/:shiftId/acknowledge`, `GET|POST /gate/patrol/rounds`, `POST /gate/patrol/rounds/:id/start`, `POST /gate/patrol/scans`.
- Admin: `GET|POST /security/guard-devices`, `PATCH /security/guard-devices/:id`, `POST …/:id/pairing-code` (step-up, noSupportAccess), `POST …/:id/reset-pin`,
  `POST …/:id/revoke` (step-up; `revokeDeviceCore`), `GET|POST /security/guard-shifts`, `PATCH /security/guard-shifts/:id`, `POST …/:id/cancel|end`,
  `GET|POST /security/patrol-checkpoints`, `PATCH …/:id`, `POST …/:id/archive|rotate-token`, `GET|PUT /security/patrol-plans` (module 08 `settings.set` with
  version), `GET /security/patrol-rounds`, `GET /security/patrol-rounds/:id`.
- Tables written: `guard_devices`, `guard_shifts`, `patrol_checkpoints`, `patrol_rounds`, `patrol_scans`, `security_incidents` (BR-17-50 only, through `createIncident`).
- Uses: crypto (pairing, token, PIN), `deviceMachine`, `shiftMachine`, `roundMachine`, PIN and roster rules, `scanValidity`, `roundAfterScan`, `outOfOrder`,
  `assertPlanWindows`, `entitlements.consumeLimit/releaseLimit('limit.guard_devices')` (BR-17-2).
- Jobs (one line in `gate.jobs.ts`): `patrol-schedule` (`plannedRounds`), `patrol-close` (`roundCloseOutcome`, `gate.patrol_round_missed`), `shift-watch` (`shiftWatch`,
  `gate.shift_missed`), `device-offline-check` (`gate.device_offline`). Event handler `PATROL_SCAN`.
- Replaces in `gate.public.ts`: nothing (guard functions are core); seeder `devices-shifts-patrol` (3 devices, roster, 8 checkpoints, "Night round" plan, 7 days of rounds).

### 17.2 gate visitors and deliveries (prefix `gate.gatevisitors`, `gate.gatedeliveries`, `gate.bootstrap`)

Spec 8.5, 8.7.1 to 8.7.3 and the gate return of 8.7.4, 8.12; BR-17-14 to 27, 31 to 37, 57, 58. Routes (all `gateDevice()`):
`GET /gate/visitors/lookup`, `POST|GET /gate/visitors/entries`, `GET /gate/visitors/entries/:id`, `POST /gate/visitors/entries/:id/resend|record-decision|cancel|check-in|exit|photo`,
`POST /gate/passes/verify` (BR-17-33 code rate limit per device with `rateLimitHit`), `POST /gate/passes/admit`, `GET|POST /gate/deliveries`,
`POST /gate/deliveries/:id/collect|return`, `GET /gate/bootstrap`, `GET /gate/summary`, `POST /gate/vehicles/unknown` (`parking.onUnknownVehicle`).

- Tables written (through the core only): `visitors`, `visitor_entries`, `visitor_passes` (admit), `deliveries`, `blacklist_entries` (hit counter).
- Uses: `createWalkIn`, `recordGuardDecision`, `resendApproval`, `cancelEntry`, `checkInEntry`, `exitEntry`, `attachEntryPhoto`, `verifyPass`, `admitPass`,
  `receiveDelivery`, `collectDelivery`, `returnDelivery`, `matchBlacklist`, `entryDtos`, `deliveryDto`, crypto `offlineSalt`/`offlineHash`, module 09
  `moveRequests.listForGate`, `renovationPermits.listForGate`.
- Owns: the Zod schemas of these bodies (export them as `gateVisitorSchemas` so `gate.events.ts` handlers can validate offline payloads in a later pass), the lookup
  (`lastPhotoUrl`, `passesValidToday`), bootstrap and gate summary readers.
- Replaces in `gate.public.ts`: nothing.
- Done (delivery and bootstrap half): `gate.gatedeliveries.{routes,controller,service}.ts` (deliveries, `POST /gate/vehicles/unknown`; schemas,
  `reportUnknownVehicle` and the `DELIVERY_*` offline handlers live in the `gate.gatevisitors.*` files), `gate.bootstrap.{routes,controller,service}.ts`; tests
  `gate.gatedeliveries.routes.test.ts`, `gate.bootstrap.events.test.ts`.

**Status 17.2 visitors: DONE.** Files `gate.gatevisitors.{validation,service,controller,routes,events}.ts` (the 8.5 routes, `gateVisitorSchemas`, the 8.12.3 visitor, pass and delivery event handlers), tests `gate.gatevisitors.{routes,events}.test.ts`. `gateQuerySchemas` there also carries the delivery, bootstrap, summary and unknown-vehicle queries, and `reportUnknownVehicle` stays in `gate.gatevisitors.service.ts`, for the deliveries half to import.

**Module 27 fix (BR-27-48, bootstrap `blacklist[].mobileHashOffline`).** `blacklist_entries.mobileEnc` (migration `20261230000200`) keeps the
normalised mobile encrypted with `encryptCode` (AES-256-GCM, HKDF(GATE_CODE_KEY,'enc')). It is written by `addBlacklist` and `addForStaff`, set to
NULL when the entry is removed (admin remove, expiry retire, `blacklist.lift`, the expiry job), and left out of exports, DTOs, audit and logs.
`GET /gate/bootstrap` now gives every ACTIVE BLOCK or WATCH entry with a mobile `mobileHashOffline = SHA-256(offlineSalt + ':' + mobile)`, also
for a number that never visited. Rows created before the column have `mobileEnc = NULL` and keep the old fallback (a visitor with the same
`mobileHash`); their number cannot be recovered from the one-way hash, so no data migration fills them.

### 17.3 resident visitors, passes and the admin visitor log (prefix `gate.me`, `gate.admin`)

Spec 8.10, 8.11, 8.7.4 resident and admin rows; BR-17-19, 27 to 30, 52, 59. Routes:

- Resident (`ctx.unitIds` only, 404 otherwise): `GET /me/visitors`, `GET /me/visitors/:id`, `GET /me/visitors/:id/photo-url`, `POST /me/visitors/:id/approve|deny`,
  `GET|POST /me/visitor-passes`, `GET /me/visitor-passes/:id` (code + QR, noSupportAccess), `POST /me/visitor-passes/:id/cancel|regenerate-code`, `GET /me/deliveries`
  (noSupportAccess), `POST /me/deliveries/:id/allow-handover`.
- Admin: `GET /visitors/summary`, `GET /visitors/entries`, `GET /visitors/entries/:id`, `GET /visitors/entries/:id/photo-url`, `GET /visitors/entries/export` (CSV, 10,000 rows,
  10 / hour / user), `POST /visitors/entries/:id/exit`, `GET|POST /visitors/passes`, `POST /visitors/passes/:id/cancel`, `GET /visitors/deliveries`,
  `POST /visitors/deliveries/:id/return`, `GET|POST /visitors/blacklist`, `PATCH /visitors/blacklist/:id`, `POST /visitors/blacklist/:id/remove`.
- Tables written: `visitor_passes` (through `createPass`, `cancelPass`, `regenerateCode`), `visitor_entries` (`decideByResident`, admin `exitEntry`), `deliveries`
  (`allowHandover`, `returnDelivery`), `blacklist_entries` (CRUD: BR-17-52, `staff.onBlacklistChanged` for mobile entries, realtime `gate.blacklist.changed`).
- Replaces in `gate.public.ts`: `gateReports.visitorLog`, `gateStats.daily`, `visitorEntries.decideFromChannel` (module 16 WhatsApp replies).
- [x] Admin half done (`gate.admin.*`). Added `GET /visitors/entries/:id/mobile` → `{ mobile }` (`security.visitors.view` + `residents.contacts.view`, noSupportAccess, audit `gate.visitor_entry.mobile_revealed`): list and detail always carry `visitor.mobileMasked` only (spec 11.1); the CSV keeps the full Mobile column for `residents.contacts.view` (8.11.2, audited by `.exported`).
- [x] Resident half done (`gate.me.{routes,service,validation,channel}.ts`; tests `gate.me.test.ts`, `gate.me.guards.test.ts`). It reuses `passView`, `canSeeMobiles`, `pagination`, `photoUrl`, `resolveRange` and the `idParam`, `many`, `page`, `limit`, `sortOrder`, `text`, `version`, `dateish`, `passBodyShape`, `passBodyRules` schemas from the admin half.

### 17.4 SOS, incidents, access cards, key register, jobs, realtime, notifications (prefix `gate.sos`, `gate.incidents`, `gate.cards`, `gate.keys`, `gate.jobs.part4`)

Spec 8.8, 8.9, 8.14, 9.1 (the jobs not owned by 17.1), 10; BR-17-38 to 45, 51, 53 to 56, 60. Routes:

- `POST /me/sos`, `GET /me/sos`, `POST /me/sos/:id/cancel`, `POST /gate/sos`, `GET /gate/sos/active`, `POST /gate/sos/:id/acknowledge|responder-status|resolve`,
  `GET|POST /security/sos`, `GET /security/sos/:id`, `POST /security/sos/:id/acknowledge|resolve`.
- Module 25 additions: `GET /me/sos/:id` (`resident.home.view`, no entitlement as every SOS route): one alert of the caller's flats (`ctx.unitIds`, or raised by
  the caller from the app) with exactly the keys of a `GET /me/sos` item (`sosDto`); no 90-day window; another flat or society is `404 SOS_NOT_FOUND`.
  `POST /me/sos`: Idempotency-Key optional (an SOS is never refused for a missing header; `idempotency()` runs after `validate` only when the header
  is sent, spec 25 11.8): same key and body replays the first answer (`Idempotent-Replay: true`), same key with another body
  `409 IDEMPOTENCY_KEY_REUSED`; without a key the route works as before. The open-SOS dedupe per flat (`200 duplicate: true`, BR-17-40) applies
  either way. The route registry reports `idempotent: false` (key not required).
- `POST /gate/incidents`, `GET|POST /security/incidents`, `GET|PATCH /security/incidents/:id`.
- `GET|POST /security/access-cards`, `GET /security/access-cards/:id`, `POST …/:id/block|unblock|return|report-lost|cancel`, `GET /gate/access-cards/lookup`,
  `GET|POST /security/key-register`, `POST /security/key-register/:id/return|report-lost`, `GET /gate/keys`, `POST /gate/keys/issue`, `POST /gate/keys/:id/return`.
- Tables written: `sos_alerts` (through the SOS core), `security_incidents` (create through `createIncident`; PATCH with `incidentMachine`), `access_cards`, `key_register_entries`
  (with module 13 `deposits.request` / `requestRefund`, module 11 `invoices.createAdHoc`).
- Jobs (one line in `gate.jobs.ts`; the foundation already registers the delayed `approval-timeout` (`timeOutEntry`) and `sos-escalate` (`escalateSos`) processors, `societyAllowed(societyId, tag)` is exported there): `approved-not-arrived`, `auto-exit`, `overstay-check`, `pass-expiry`, `delivery-reminders`,
  `key-overdue`, `retention-purge`, `conflict-digest`. Event handlers `KEY_ISSUE`, `KEY_RETURN`.
- Replaces in `gate.public.ts`: `gateReports.incidents`, the bodies of `onDepositPaid` / `onDepositRefunded` (`gate.cards.deposits.ts`), `accessCards.isUidInUse` is core already.
- Owns the timeline readers of `/security/sos/:id` (audit rows) and the `sos.updated` payload shape of 8.8.3.
- [x] Access cards, key register, jobs (`gate.cards*`, `gate.keys*`, `gate.jobs.part4*`): routes, `KEY_ISSUE`/`KEY_RETURN`, the 8 jobs, deposit callbacks; tests `gate.cards.routes`, `gate.keys.routes`, `gate.jobs.part4`. Gate routes check the permission before `gateDevice()` (403 before 401, so the permission matrix holds).

## Notes from the foundation tests

- Foundation tests: `gate.state.test.ts` (14), `gate.rules.test.ts` (17), `gate.crypto.test.ts` (5), `gate.core.test.ts` (12: walk-in, decisions, time-out,
  resend, blacklist BLOCK, photo, replay, exit, passes, deliveries, SOS, offline events, closure), `gate.wiring.test.ts` (3: templates, exports, purge).
- DTO readers and `lockRow` take the caller's `t`: inside a transaction always pass it (uncommitted rows are invisible to other connections), and never
  `Promise.all` queries on the same `t`.
- `gateEvents.apply` runs each handler under a `SAVEPOINT`: a REJECTED event leaves no rows and drops its after-commit hooks; a `deferFail` keeps them.
- The middleware `gateDevice()` and `seedGateDemo()` are compiled but not exercised by the foundation tests (17.1 tests the middleware through its routes;
  `npm run seed` runs the demo seed on a developer database).

- Run tests with `--maxWorkers=1 --testTimeout=120000`; `gateWorld(plan)` signs in through the API and creates buildings, units, two gates and a guard (about 10 s).
- `notify()` runs the real module 16 engine only when `M16_REAL_NOTIFY=1` (see `tests/setup/real-notify.ts`); otherwise the stand-in records the call in the dev inbox.

## Module 27.6 changes (guard console safety screens)

- NEW `gate.safety.events.ts` replaces the foundation handlers of `SOS_RAISE`, `SOS_ACK`, `SOS_RESOLVE` and `INCIDENT_CREATE` (registered in
  `gate.events.ts`): the payload is validated with the online route's Zod schema (`REJECTED VALIDATION_FAILED` instead of a database error
  that failed the whole module 27 batch); `SOS_ACK` / `SOS_RESOLVE` accept `targetClientEventId` (`ACTION_TARGET` byClientEventId); an offline
  SOS deduped onto the flat's open SOS (BR-17-40) is APPLIED, a resend of the same `clientEventId` stays DUPLICATE (spec 27 5.9).
- `POST /gate/sos/:id/acknowledge` (and the admin one) now pass `clientEventId` to the audit row; acknowledge and resolve with an already
  applied `clientEventId` answer `200` with the alert (same alert) or `409 CLIENT_EVENT_CONFLICT` (another alert).
- `GET /gate/sos/active` items add `raisedVia`, `acknowledgedByUserId`, `acknowledgedAt`, `responderUpdatedAt` (additive) and the answer is
  `Cache-Control: no-store`. The realtime `sos.*` payload is unchanged.
- Full contract: `src/modules/gate-console/README.md` section 10.

## Module 27.7 change (guard console shift handover)

- `POST /gate/shift/login` `pendingHandover` keeps `fromShiftId` and `fromGuard` (spec 8.4.3) and adds `endedAt`, `handoverNote`,
  `handoverChecklist`, `handoverSnapshot` and `handedToMe` (additive), so the incoming guard reads the summary before
  `POST /gate/shift/handovers/:shiftId/acknowledge` (spec 27 US-27-13). Full contract: `src/modules/gate-console/README.md` section 11.3.
