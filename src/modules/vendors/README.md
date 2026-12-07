# Module 21: Vendors, purchase orders, assets and maintenance (backend)

Spec: `Society_Management_Build_Modules/Markdown_for_AI/21_Vendors_POs_Assets_Maintenance.md`. Permission holders follow
`ROLES_AND_PERMISSIONS.md`. For the spec's open questions (section 17), the code does exactly what the business rules say today. Anything
unclear is listed under "Open questions" below.

## 1. What the foundation provides (branch `tmp/21-prep-be`)

| Area                                 | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tables (section 7)                   | `migrations/20261212000100` … `001000` (10 tables), `001100` cross FKs (`assets.purchaseOrderId`, `society_staff.vendorId`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Models                               | `src/models/{vendor,vendor-contract,asset,purchase-order,purchase-order-line,vendor-bill,maintenance-schedule,work-order,utility-meter,utility-reading}.model.ts`, registered with their associations in `models/index.ts`. Generated columns (`gstinKey`, `vendorInvoiceNoKey`, `outstandingPaise`, `billableKey`, `readingDateKey`) are NOT mapped: read them with raw SQL, or compute them (`netPayablePaise − paidPaise`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Names and enums                      | `vendors.constants.ts`: PERM, ENT, SETTING, ENTITY, FILE_PURPOSE, every section 7.0 enum, LIMITS, TDS, JOBS, AUDIT, RT, NOTIFY, ERR, WARN, APPROVAL_TYPE, SERIES, PURGE_ORDER                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Types                                | `vendors.types.ts` (settings, 8.10 / 8.11 service shapes, `Paged`, `Warning`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| State machines                       | `vendors.state.ts` (6.1 – 6.9: `canTransition`, `assertTransition`, the transition tables)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Pure rules (unit tested)             | `vendors.gstin.ts` (BR-21-2/3/4/6), `vendors.money.ts` (PO line and bill GST maths, BR-21-34/41 journal lines, SLM/WDV book value BR-21-49), `vendors.tds.ts` (BR-21-37 thresholds with effective dates), `vendors.recurrence.ts` (BR-21-53/54), `vendors.readings.rules.ts` (consumption, RESET, HIGH/ZERO flag BR-21-64/65)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Validation                           | `vendors.validation.ts` (primitives) + one strict Zod file per part: `vendors.vendors.validation.ts`, `vendors.po.validation.ts`, `vendors.bills.validation.ts`, `vendors.assets.validation.ts`, `vendors.meters.validation.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| HTTP                                 | `vendors.http.ts` (route helpers, `anyMeterFeature` for BR-21-60, `featureWhen`, `stepUpWhen`, rate limits), `vendors.routes.ts` mounted once in `app.ts`; one route file per part (all 79 routes, full middleware)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Services                             | one skeleton per area (`vendors.<area>.service.ts`); every function throws `501 NOT_IMPLEMENTED` until its part fills it. Keep each signature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Shared                               | `vendors.shared.ts`: ctx helpers, 404 factories, `checkVersion`, `vendorsTx` (READ COMMITTED), `lockRow` / `findRow`, `inSavepoint`, `vendorsSettings`, `snapshot` (bank secrets dropped, phones masked), `auditVendors`, `emitAfterCommit`, `notifyAfterCommit` (always with `societyId`), `touchReports`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Ports                                | `vendors.ports.ts`: `files` (placeholder over the module 05 memory store), `compliance` (module 23 stub), `checklists` (module 28 stub, no template exists), `reportsCache` (module 24 stub), `renderer` (real PO PDF and QR sheet). `setVendorsPorts()` restores the defaults; `vendorsPortCalls` records calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Public API                           | `vendors.public.ts`: 8.10 and 8.11 with real readers (`vendors.get`, `getAssignable`, `vendorIdsForUser`, `forUser`, `assets.get`, `vendorBills.getPayable`) and typed stubs for the rest; `registerVendors()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Boot (`registerVendors`, idempotent) | notify templates (17, `vendors.notify.templates.ts`), export provider, purge handler (order 100) + retention-expiry handler, approval types `PURCHASE_ORDER` / `VENDOR_BILL` (handlers in `vendors.lifecycle.ts`: real `describe`, seams for the transitions), unit guard BR-21-72 (real), queue `vendors` (concurrency 5; `vendors.jobs.ts` has one slot per part plus `jobMayRun`). Other modules' ports are wired ONLY with real readers: staff `vendors.get`, helpdesk `vendors.getAssignable/vendorIdsForUser`, accounts `vendors.exists/getBill`. The part that fills a function wires the rest in its slot in `registerVendors`: 21.3 accounts `recordPayment/reversePayment`, 21.4 helpdesk `workOrders.createFromTicket/cancel`, 21.5 billing `meterSources.register` x3 + `meters.markBilled`. So nothing that works today starts answering 501. Called from `server.ts`, `worker.ts` and `scripts/seed.ts`. |
| Seed                                 | `vendors.seed.ts` + `seeders/vendors.ts` (Sky Heights only; parts add their lines)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Tests                                | `tests/helpers/vendors.ts` (`resetVendors`, `vendorsWorld`, factories); `tests/modules/vendors/vendors.{wiring,rules,state,validation}.test.ts` (34 tests). Module 20's `staff.people.test.ts` now inserts real vendor rows (`society_staff.vendorId` FK). `access-control/tenant-isolation.test.ts` lists every module 21 id route under the part that must prove its 404 (T21-31): each part adds that check to its own test file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 2. Endpoints

All 69 rows of 8.0, plus 2 extra (deviations D1, D2). Rows that list more than one path become separate routes, giving 79 routes in all.
Common to every route: `society()` → `can(permission)` → plan (`mode: 'read'` on GET) → `validate` (strict) → body-dependent plan check
(`featureWhen`) → step-up → rate limit → `idempotency()` → handler. List responses use `okList` (`data[]` + `pagination`). Errors follow
the section 8 tables.

| #     | Method, path                                                                                                                                     | Permission                                                                     | Plan                                                                                                                                                             | Extra                                    | Part |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---- |
| 1–2   | GET `/vendors`, `/vendors/:id`                                                                                                                   | vendors.vendors.view                                                           | procurement.vendor_master (read)                                                                                                                                 |                                          | 21.1 |
| 3     | POST `/vendors`                                                                                                                                  | vendors.vendors.create                                                         | vendor_master; + `kyc_documents_and_expiry` when `kycDocuments` sent                                                                                             | Idem                                     | 21.1 |
| 4     | PATCH `/vendors/:id`                                                                                                                             | vendors.vendors.edit                                                           | same                                                                                                                                                             |                                          | 21.1 |
| 5     | DELETE `/vendors/:id`                                                                                                                            | vendors.vendors.delete                                                         | vendor_master                                                                                                                                                    | body `{version}`                         | 21.1 |
| 6     | POST `/vendors/:id/status`                                                                                                                       | vendors.vendors.edit                                                           | vendor_master; + `blacklisting` for BLACKLISTED                                                                                                                  | step-up for BLACKLISTED                  | 21.1 |
| 7     | PUT `/vendors/:id/bank-details`                                                                                                                  | vendors.vendors.edit                                                           | bank_details_with_verification                                                                                                                                   | step-up, 10/h                            | 21.1 |
| 8     | POST `/vendors/:id/bank-details/verify`                                                                                                          | vendors.vendors.edit (+ finance.bank.view in service)                          | bank_change_maker_checker                                                                                                                                        | step-up, Idem                            | 21.1 |
| 9     | POST `/vendors/:id/bank-details/reveal`                                                                                                          | vendors.vendors.view (+ finance.bank.view in service)                          | bank_details_with_verification                                                                                                                                   | noSupportAccess, step-up, 10/h, no-store | 21.1 |
| 10–11 | POST `/vendors/:id/portal-invite`, `/portal-revoke`                                                                                              | vendors.vendors.edit                                                           | vendor_portal                                                                                                                                                    | invite Idem                              | 21.1 |
| D1    | GET `/vendors/options`                                                                                                                           | ANY of vendors.vendors.view, vendors.purchase_orders.view, vendors.assets.view | vendor_master (read)                                                                                                                                             |                                          | 21.1 |
| D2    | GET `/vendors/meta`                                                                                                                              | same ANY                                                                       | none                                                                                                                                                             |                                          | 21.1 |
| 12–18 | `/vendor-contracts` list, detail, create (Idem), patch, activate, terminate, renew (Idem), delete                                                | view / create / edit / delete of vendors.vendors                               | amc_and_service_contracts                                                                                                                                        |                                          | 21.1 |
| 19–29 | `/purchase-orders` list, detail, create (Idem), patch, delete, submit (Idem), withdraw, issue, receipts (Idem), cancel (step-up), close, pdf-url | vendors.purchase_orders.* per 8.0                                              | purchase_and_work_orders; create/patch + `comparison_sheet` when quotations sent; submit + `threshold_based_approvals`; receipts = `receipt_and_completion` only |                                          | 21.2 |
| 30–37 | `/vendor-bills` list, `tds-preview`, detail, create (Idem), patch, delete, submit (Idem), withdraw, cancel (approve; step-up, Idem)              | per 8.0                                                                        | vendor_bills_and_three_way_match; submit + threshold_based_approvals                                                                                             |                                          | 21.3 |
| 38–45 | `/assets` list, detail, create (Idem), patch, delete, status, `qr-tags` (202, 10/h), `:id/qr-token/rotate`, `scan/:qrToken`                      | vendors.assets.*                                                               | asset_register; qr_asset_tags; asset_qr_information_page (scan); + warranty_and_amc_links / lifecycle_cost… / statutory_inspections when those fields are sent   |                                          | 21.4 |
| 46–49 | `/maintenance-schedules` list, detail, preview, create (Idem), patch, status                                                                     | vendors.assets.*                                                               | calendar_pm_plans; + meter_based_pm_plans for METER or CALENDAR_OR_METER; + inspection_checklists… when `checklistTemplateId` sent                               |                                          | 21.4 |
| 50–56 | `/work-orders` list, detail, create (Idem), patch, assign, status, verify, cancel                                                                | vendors.assets.*                                                               | asset_register; + vendor_rating_and_scorecard when `rating` sent                                                                                                 |                                          | 21.4 |
| 57–60 | `/utility-meters` list, detail, create (Idem), patch, replace (Idem)                                                                             | vendors.assets.*                                                               | BR-21-60 (`anyMeterFeature`)                                                                                                                                     |                                          | 21.5 |
| 61–68 | `/utility-readings` list, create (Idem), `approve`, `import` (Idem), patch, delete, reject, void (step-up)                                       | vendors.assets.*                                                               | BR-21-60                                                                                                                                                         |                                          | 21.5 |
| 69    | GET `/me/utility-readings`                                                                                                                       | resident.dues.view                                                             | resident_consumption_view (read)                                                                                                                                 |                                          | 21.5 |

## 3. Response contract

Money is integer paise, quantities and meter values are integer milli-units, rates are 4-decimal strings, dates are `YYYY-MM-DD` (society
local), instants are ISO UTC. Every detail and write response carries `version`. Embedded references are always objects, never bare ids
(`vendor`, `asset`, `createdBy`, …). `{ id, name }` people are users. Files are `{ id, name, contentType }`. URLs come only from a
`*-url` endpoint or `files[].url` (see 3.9). `warnings[]` = `[{ code, message, …detail }]`, present (maybe empty) on create, patch and
submit responses.

Shared pieces:

```ts
VendorRef  = { id, vendorCode, legalName, tradeName: string|null }
UserRef    = { id, name }
FileRef    = { id, name, contentType, url: string|null, expiresAt: string|null }   // url signed for 15 min, null when not CLEAN
AssetRef   = { id, assetCode, name }
Approval   = module 14 publicStatus(...) | null
```

### 3.1 Vendors (21.1)

- `defaultTdsRatePct` is `string|null`. It defaults to NULL, which means the rule rate of the section is used (7.1); it is accepted as `null` on
  create and patch.
- List item: `{ id, vendorCode, legalName, tradeName, primaryCategory, otherCategories, entityType, status, gstRegistrationType, gstin, pan,
stateCode, mobile, bankStatus, bankMasked, kycHasExpired, kycNextExpiryOn, ratingAvg: "4.50"|null, ratingCount, portalStatus }`.
  `stateCode` and `gstRegistrationType` were added for the FE (coordinator item 4). `mobile` is shown unmasked to holders of `vendors.vendors.view`.
- Detail: every column except `*Enc` / `*Hash`, plus `bankMasked`, `bankIfsc`, `bankAccountHolder`, `bankVerifiedBy: UserRef|null`,
  `bankVerifiedAt`, `pendingBank: { holder, ifsc, masked, requestedBy: UserRef, requestedAt, sharedWithVendorCode: string|null } | null`,
  `kycDocuments: [{ docType, validUntil, file: FileRef }]`, `portalMembership: 'INVITED'|'ACTIVE'|'SUSPENDED'|'ENDED'|null`,
  `counts: { openPurchaseOrders, unpaidBills, outstandingPaise, activeContracts, openWorkOrders, assetsSupplied }`, `createdBy: UserRef|null`,
  `version`.
- Create `201`: the detail plus `warnings`. Patch `200`: the detail plus `warnings`.
- Status `200`: `{ id, status, statusReason, blacklistedUntil, portalStatus, version, warnings, openItems: { purchaseOrders: [{ id, poNumber, status }],
workOrders: [{ id, workOrderNo, status }], contracts: [{ id, title, status }] } }`.
- Bank PUT `200`: `{ id, bankStatus, bankMasked, pendingBank: { holder, ifsc, masked }, warnings, version }`. Verify `200`: `{ id, bankStatus,
bankMasked, bankIfsc, bankAccountHolder, pendingBank: null, version }`. Reveal `200`: `{ accountNumber, ifsc, accountHolder }`.
- Portal invite `201`: `{ vendorId, invitationId, portalStatus: 'ENABLED', version }`. Revoke `200`: `{ vendorId, portalStatus: 'REVOKED', version }`.
- D1 `/vendors/options` `200`: `[{ id, vendorCode, legalName, tradeName, status, stateCode, gstRegistrationType, defaultTdsSection,
defaultTdsRatePct, paymentTermsDays, bankStatus }]`. ACTIVE only unless `includeInactive=true`. It never returns bank numbers, PAN, mobile
  or KYC data.
- D2 `/vendors/meta` `200`: `{ societyStateCode: string|null, societyGstin: string|null, settings: { minQuotations,
quotationsRequiredAbovePaise, billVarianceTolerancePct, billVarianceToleranceMaxPaise, workOrderSignOffRequired, readingPhotoRequired,
highConsumptionFactor, kycBlockOnExpiry, gstInputClaimable } }`. `societyStateCode` = the first 2 digits of the society GSTIN, else the GST
  code of `societies.state` (coordinator items 5 and 6).

### 3.2 Contracts (21.1)

- List item: `{ id, vendor: VendorRef, contractRef, title, contractType, startDate, endDate, valuePaise, billingCycle, status, daysToExpiry,
coveredAssetCount }`.
- Detail: every column, `vendor`, `documents: FileRef[]`, `coveredAssets: AssetRef[]`, `previous: { id, title, status }|null`,
  `renewal: { id, title, status }|null`, `version`. Create, patch, activate, terminate and renew return the detail plus `warnings`
  (renew `201` = the new DRAFT). Activate with an expired KYC and `vendors.kycBlockOnExpiry` off succeeds with
  `warnings: [{ code: 'VENDOR_KYC_EXPIRED', message }]` (BR-21-11). Delete `204`.
- General rule: EVERY write that can warn (create, patch, status change, activate, submit, issue, bank PUT) returns
  `warnings: [{ code, message, ...detail }]`, an empty array when there is nothing to report.

### 3.3 Purchase orders (21.2)

- List item: `{ id, poNumber, title, vendor: VendorRef, orderType, orderDate, status, totalPaise, receivedValuePaise, billedTaxablePaise,
isInterState, pdfReady, createdAt }`.
- Detail: header columns, `vendor: VendorRef & { gstin, stateCode }`, `contract: { id, title }|null`, `isInterState`,
  `societyStateCode`, `lines: [{ id, lineNo, itemType, description, hsnSac, uom, quantityMilli, ratePaise, gstRatePct, taxableValuePaise,
cgstPaise, sgstPaise, igstPaise, lineTotalPaise, receivedQtyMilli, asset: AssetRef|null }]`, `subtotalPaise`, `cgstPaise`, `sgstPaise`,
  `igstPaise`, `totalPaise`, `quotations: [{ no, vendorId, vendorName, amountPaise, validUntil, file: FileRef|null, note, isLowest,
isSelected }]`, `quotationJustification`, `bills: [{ id, billNo, vendorInvoiceNo, status, taxableValuePaise }]`, `approval`,
  `receiptFiles: FileRef[]`, `pdfReady` (= `pdfFileId != null`), `createdBy: UserRef|null`, `version` (coordinator items 1 and 2).
- Create / patch: the 8.3.2 response (`lines[]` amounts, totals, `quotationSummary: { count, lowestNo, selectedIsLowest }`) plus the detail
  fields above and `warnings`.
- Submit `200`: `{ id, status, poNumber, approvalRequestId, warnings }`. Issue `200`: `{ id, status, poNumber, version, warnings }`. Withdraw / cancel / close `200`: `{ id, status, version }`.
- Receipts `200`: `{ id, status, receivedValuePaise, lines: [{ lineId, receivedQtyMilli }], version }`. PDF `200`: `{ url, expiresAt }`.
- Done (21.2): every route above. Additions: the detail also carries `description`, `expectedDeliveryDate`, `deliveryLocationNodeId`,
  `ledgerAccountCode`, `terms`, `receivedValuePaise`, `billedTaxablePaise`, `selectedQuotationNo`, `quotationSummary`, `approvalRequestId`,
  `decisionReason`, `orderDate`, `approvedAt`, `issuedAt`, `lastReceivedOn`, `cancelledAt`/`cancelReason`, `closedAt`/`closeReason`;
  submit also returns `version`. Quotation copies are `VENDOR_DOCUMENT` files linked to `purchase_order`; receipt evidence is `WORK_PHOTO`
  linked to `purchase_order_receipt`. The PDF (`vendors.po.pdf.ts`) is the default `renderer.purchaseOrderPdf`.
- For 21.3 (bills): `vendors.po.core.ts` `poForBilling(societyId, poId, { t, lock })` (header + lines with `receivedQtyMilli` and
  `receivedValuePaise`), `receivedValueOf(qtyMilli, ratePaise)`; `billedTaxablePaise` is owned by 21.3 (PO code only reads it); `vendors.po.service.ts` `autoClosePurchaseOrder(ctx, poId, t)` (BR-21-31 auto close in
  `recordPayment`, audited).

### 3.4 Vendor bills (21.3)

- List item: `{ id, billNo, vendor: VendorRef, vendorInvoiceNo, billDate, dueDate, status, matchStatus, totalPaise, netPayablePaise,
paidPaise, outstandingPaise, purchaseOrder: { id, poNumber }|null }`.
- Detail: every column, `vendor`, `purchaseOrder`, `contract`, `outstandingPaise` (net − paid), `payments: [{ expenseId, amountPaise, at }]`,
  `files: FileRef[]` (bill copies), `approval`, `journal: { voucherNo }|null`, `tdsBreakdown: { section, ratePct, priorTaxablePaise,
priorTdsPaise, thresholdCrossed }`, `createdBy: UserRef|null`, `version` (coordinator item 3).
- TDS preview: the 8.4.2 object. Create / patch: the 8.4.3 response plus the detail fields and `warnings`. Submit `200`: `{ id, status,
billNo, matchStatus, approvalRequestId, warnings }`. Withdraw `200`: `{ id, status, version }`. Cancel `200`: `{ id, status: 'CANCELLED',
reversalVoucherNo, version }`.
- 21.3 additions (additive only): `contract` is `{ id, title, status }|null`; create / patch also return `match: { billableTaxablePaise,
variancePaise, tolerancePaise }|null` (null without a PO); submit also returns `version`. Files: `vendors.bills.{service,rules,lifecycle,
report,seed}.ts`. The match reads the received value through 21.2's `poForBilling` (Σ line `receivedValuePaise` = roundHalfUp(receivedQtyMilli × ratePaise, 1000));
  `purchase_orders.billedTaxablePaise` is kept = Σ taxable of the PO's PENDING_APPROVAL … PAID bills (refreshed on every bill status change,
  no PO version bump). `paymentsAndTds.depositsBySection.deductedPaise` = this module's bill TDS (all vendors) + module 13's own expense TDS.

### 3.5 Assets (21.4)

- List item: the 8.5.1 item, with `amc` and `statutory` as given there.
- Detail: every column (so `complianceItemId` is FLAT on the detail; the `statutory` object also repeats it as `statutory.complianceItemId`, the
  same value as in the 8.5.2 create response) plus `location: { id, label }|null`, `locationLabel`, `parent: AssetRef|null`, `supplier: VendorRef|null`,
  `purchaseOrder: { id, poNumber }|null`, `amc`, `bookValuePaise`, `components: AssetRef[]`, `schedules: [{ id, title, nextDueDate, status }]`,
  `recentWorkOrders: [{ id, workOrderNo, title, status, completedAt }]`, `meters: [{ id, meterCode, meterType }]`, `media: FileRef[]`,
  `qrUrl`, `version`.
- Create / patch: the 8.5.2 response. Status `200`: `{ id, status, totalDowntimeMinutes, version }`. QR tags `202`: `{ jobId }`.
  Rotate `200`: `{ qrUrl, version }`. Scan `200`: the list item plus `openWorkOrders: [{ id, workOrderNo, title, status, priority, dueAt }]` and
  `lastService: { workOrderNo, completedAt }|null`.
- QR sheet download (same pattern as the PO `pdf-url`, 8.3.7): `GET /api/v1/assets/qr-tags/:jobId/pdf-url` with the `jobId` of the `202`
  (`qr-sheet:req_…`, URL-encode it). Permission `vendors.assets.view`, feature `assets.qr_asset_tags` (read).
  `200 { url, expiresAt, fileId }` (attachment URL, 15 min; dev placeholder `/api/v1/dev/files/:fileId`); `409 PDF_NOT_READY` while the job
  runs (retry after 3 s; the `vendors.qr_sheet_ready` in-app notification also says it is ready); `404 FILE_NOT_FOUND` for an unknown or
  expired job (kept 24 h in `lib/kv`), another user or society (the PDF is the requester's only), or a job that found no asset;
  `400 VALIDATION_FAILED` for a malformed `jobId`.

### 3.6 Schedules and work orders (21.4)

- Schedule list item: `{ id, title, asset: AssetRef|null, locationLabel, workType, triggerType, frequency, intervalCount, nextDueDate,
meter: { id, meterCode }|null, assignee: { type, id, name }|null, priority, status }`. Detail: every column plus the refs and
  `preview: string[]` (12 dates). Preview: `{ occurrences: string[], meterTarget: { targetMilli, warnAtMilli, lastReadingMilli }|null }`.
  Create `201`: `{ id, title, nextDueDate, preview, version }`. Patch / status: the detail.
- Work order list item: the 8.7.1 item. Detail: every column plus `asset`, `unit: { id, label }|null`, `locationLabel`, `assignee`,
  `photos: FileRef[]`, `checklist: { templateId, runId, result }|null`, `ticket: { id, title: string|null }|null`,
  `schedule: { id, title, triggerType }|null`, `meterReadingRequired: boolean` (true when the schedule's `triggerType` is METER or
  CALENDAR_OR_METER, i.e. COMPLETE needs `meterReadingMilli`, BR-21-56), `purchaseOrder: { id, poNumber }|null`, `completedBy`/`verifiedBy: UserRef|null`, `timeline: [{ at,
action, actor: UserRef|null, note }]`, `version`. Create `201`: the 8.7.2 response. Patch / assign / verify / cancel: the detail. Status
  `200`: `{ id, status, startedAt, completedAt, slaBreached, version }`.

### 3.7 Meters and readings (21.5)

- Meter list query: the 8.8.1 filters plus `assetId` (schedule meter picker; an addition to the spec). Meter list item: the 8.8.1 item plus
  `multiplier`, `serialNo`. Detail: every column plus `unit`, `asset`, `recentReadings` (12, reading
  item shape), `replacedBy: { id, meterCode }|null`. Create / patch: the detail. Replace `201`: `{ oldMeterId, newMeterId }`.
- Reading list item: the 8.9.1 item plus `previousReadingMilli`, `note`.
- With `route=true`, the list returns `RouteRow[]`: `{ meter: { id, meterCode, meterType, scope, uom, multiplier, isBillable, unit:
{ id, label }|null }, lastReading: { readingDate, readingMilli }|null, averageConsumptionMilli: number|null, photoRequired: boolean }`.
  `averageConsumptionMilli` is the mean consumption of the last 3 APPROVED NORMAL readings that the HIGH flag uses (BR-21-65); it is null when
  there are fewer than 3. `photoRequired` = `vendors.readingPhotoRequired` AND the meter is billable (coordinator item 5).
- Record `201`: the 8.9.2 response. Patch / reject / void: the reading item plus `version`. Delete `204`. Approve: the 8.9.4 object.
  Import: the 8.9.5 object. `/me/utility-readings`: the 8.9.6 object.
- 21.5 notes: reading items also carry `version`; `recordedBy` is null for seeded or system rows. Import `errors[].row` is the 1-based data row
  (the header line is not counted); a real run with row errors answers `422 IMPORT_INVALID` with `errors[] = { field: 'rows[<row>]', message, code,
row }`. The import route passes the `Idempotency-Key` as the third argument of `importReadings` (stored as `importRef`). Replace copies the old
  meter's `multiplier` and `locationNodeId` to the new one. A work app COMPLETE with `meterReadingMilli` on a METER / CALENDAR_OR_METER schedule
  also records a RECORDED reading (source WORK_ORDER) on the schedule's meter, unless that meter already has a reading for today.
- Meter PM hand-off (21.4 ↔ 21.5): readings queue `vendors:pm-generate` with `{ societyId, meterIds, requestId }` (PM meter types only) after
  commit. 21.4's processor calls `runMeterPm(data)` (`vendors.readings.core.ts`) when `meterIds` is set; that calls 21.4's
  `evaluateMeterSchedules(societyId, meterIds)` exported from `vendors.schedules.service.ts` (501 until 21.4 is merged). The daily run calls
  `sendReadingsFlaggedDigest(societyId)` (open question 5).

- Integration (FE alignment): `GET /utility-readings` `flag` takes a comma list like `status` (`flag=HIGH,ZERO`); `GET /me/utility-readings` adds
  `hasBillableMeter: boolean` (the flat has a billable UNIT meter of the requested `meterType`; S14 hides itself when false).
- Integration wiring: `vendors:pm-generate` with `meterIds` → `runMeterPm` → `evaluateMeterSchedules` (direct import); daily run calls
  `sendReadingsFlaggedDigest`; `kyc-expiry` runs 21.1's vendor pass then 21.4's `runWarrantyReminders()`; module 28 `workerAction` uses 21.4's
  `applyWorkAction(..., { worker: true })` (21.5 keeps its input checks; START also sets `acceptedAt`). PO submit/approve use 21.1's
  `assertVendorActive` / `kycExpiryCheck`; the last bill payment closes the PO through 21.2's `autoClosePurchaseOrder` (reason
  "Closed automatically: fully billed and paid").

### 3.8 Errors

Codes are in `ERR` and follow the section 8 tables. A skeleton handler answers `501 NOT_IMPLEMENTED`.

### 3.9 Files (coordinator item 7)

Detail responses embed `FileRef` with a signed `url` (15 min, `files.downloadUrl` port, `disposition: 'inline'`) for bill copies
(`VENDOR_INVOICE`), receipt files and work photos (`WORK_PHOTO`), contract and KYC documents (`VENDOR_DOCUMENT`) and asset media
(`ASSET_MEDIA`). This is the module 01 pattern: upload first, then send `fileIds`. No extra download endpoint is needed. The PO PDF has its
own `pdf-url` endpoint (row 29).

## 4. Rules for parts

1. Work only in your own files (the prefix in section 5). Shared files (`constants`, `shared`, `ports`, `types`, `http`, `public`,
   `lifecycle`, `seed`) may only be APPENDED to, in your own clearly marked block. Do not rename foundation exports.
2. Replace the bodies of your skeleton functions and keep their signatures and route wiring. If a route has to change, update this README
   in the same commit.
3. Writes: `vendorsTx` → lock rows in the documented order (vendor → contract → PO → bill → asset → schedule → work order → meter →
   reading) → `checkVersion` → write → `auditVendors` (with `snapshot()`s) → `notifyAfterCommit(t, key, recipients, data, ctx)` →
   `emitAfterCommit` → `touchReports` (POs, bills, vendors).
4. Never put bank numbers in audit rows, logs or responses (except reveal). `snapshot()` already drops them.
5. Number series: `nextNumber(societyId, SERIES.x, { date, transaction: t })`; PO and bill numbers are taken at approval, work order numbers
   at creation.
6. Approvals: the `vendors.lifecycle.ts` seams (`onPoApproved`, …) are filled by 21.2 (PO) and 21.3 (bill). `registerType` is already done.
7. Tests: each part writes its own `tests/modules/vendors/vendors.<area>.test.ts`, using `tests/helpers/vendors.ts`. Run one file at a
   time on your pool DB. Update `tests/modules/access-control/tenant-isolation.test.ts` only for your routes (they are already listed in
   `covered`; the comment there names the part that proves each one).
8. Notify recipients come from `usersWithPermission` (module 03) or the portal / assignee user. Templates are already registered.

## 5. Part split

| Part                                                   | Prefix (files)                                                                                                                                                                          | Routes            | Jobs                                                                                            | Seed lines (Sky Heights)                                                                | Tests                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 21.1 Vendors, bank, KYC, portal, contracts             | `vendors.vendors.*`, `vendors.contracts.*`; lifecycle `onVendorBlocked` call; public `vendors.get/getAssignable/vendorIdsForUser/forUser` (real already)                                | rows 1–18, D1, D2 | `kyc-expiry` (vendor part: KYC flags, reminders, blacklist reinstatement), `contract-reminders` | VEN-0001 … VEN-0003 (bank VERIFIED on 0001), Lift AMC 2026-27                           | `vendors.vendors.test.ts`, `vendors.bank.test.ts`, `vendors.contracts.test.ts`                                |
| 21.2 Purchase orders, receipts, approval               | `vendors.po.*`; lifecycle `onPo*`; public `purchaseOrders.listForVendor/getForVendor`                                                                                                   | rows 19–29        | `render-po-pdf`                                                                                 | one PO (ISSUED)                                                                         | `vendors.po.test.ts`, `vendors.po-approval.test.ts`                                                           |
| 21.3 Bills, 3-way match, TDS, payment hand-off         | `vendors.bills.*`; lifecycle `onBill*`; public `vendorBills.recordPayment/reversePayment`, `vendorReports.paymentsAndTds`; accounts port `vendors.getBill/recordPayment/reversePayment` | rows 30–37        | none                                                                                            | one bill (APPROVED, unpaid)                                                             | `vendors.bills.test.ts`, `vendors.bills-approval.test.ts`, `vendors.payments.test.ts`                         |
| 21.4 Assets, QR, schedules, work orders                | `vendors.assets.*`, `vendors.schedules.*`, `vendors.workorders.*`; public `assets.*`, `workOrders.createFromTicket/cancelForTicket`                                                     | rows 38–56        | `pm-generate`, `work-order-overdue`, `render-qr-sheet`, `kyc-expiry` (warranty part)            | LIFT-001…003, DG-001, PUMP-001, FIRE-001, monthly lift schedule, WO "Lift 2 stopped"    | `vendors.assets.test.ts`, `vendors.schedules.test.ts`, `vendors.workorders.test.ts`, `vendors.ticket.test.ts` |
| 21.5 Meters, readings, resident view, work app service | `vendors.meters.*`, `vendors.readings.*`, `vendors.work.*`; public `utilityReadings.*`, `workOrders.*ForWorker/worker*`, `assets.getByQrTokenForWorker`, billing meter source           | rows 57–69        | `pm-generate` on demand `{ meterIds }` (calls 21.4's evaluator)                                 | DG-HRS-001 + 250 h schedule, 12 Tower A water meters with 3 months of APPROVED readings | `vendors.meters.test.ts`, `vendors.readings.test.ts`, `vendors.resident.test.ts`, `vendors.work.test.ts`      |

Order: 21.1 first (the others need vendors). 21.2 and 21.4 can run in parallel after it. 21.3 needs 21.2 (PO match). 21.5 needs 21.4
(the meter schedules); its readings-only work can start earlier.

21.4 meter PM evaluator (BR-21-55), for 21.5: `evaluateMeterSchedules(societyId: number, meterIds: number[], opts?: { requestId?: string }):
Promise<{ created: number[] }>` in `vendors.schedules.service.ts` (own transaction per schedule; call it after commit or enqueue `pm-generate`
with `{ societyId, meterIds }`). 21.5's worker completion reuses `applyWorkAction(ctx, id, input, t, { worker })` from
`vendors.workorders.service.ts`.
The warranty part of `kyc-expiry` is `runWarrantyReminders(now?: Date): Promise<number>` in `vendors.workorders.jobs.ts` (all societies,
`jobMayRun` gated); 21.1's processor calls it, and 21.4 registers no `kyc-expiry` processor.

## 6. Deviations

- D1 `GET /vendors/options` and D2 `GET /vendors/meta` are not in 8.0. They were added because Accountants hold PO view/create but not
  `vendors.vendors.view`, and the PO, bill and reading editors need the vendor picker, the society GST state code and the client settings.
  Permission: ANY of `vendors.vendors.view`, `vendors.purchase_orders.view`, `vendors.assets.view`. The response leaves out bank, PAN and
  mobile data.
- Constraint prefixes: `fk_pur_*` / `ck_pur_*` for `purchase_orders` (`po` is taken by `payment_orders`) and `fk_urd_*` / `ck_urd_*` for
  `utility_readings` (`ur` is taken by `unit_residents`). The CHECK names that the spec spells out (`ck_po_total`, `ck_ur_reset`, …) are
  kept.
- There are no FKs on `expenses.vendorId` / `vendorBillId` (module 13). Module 13's tests use ids that do not exist, and module 13 checks
  these ids through the accounts `vendors` port anyway.
- Purge order is 100 (the codebase uses accounts = 130, helpdesk = 150). It runs after modules 13 and 15. `work_orders.ticketId` is
  ON DELETE SET NULL. Vendors and contracts that have bills or POs are anonymised (contact, bank and PII cleared) instead of deleted. Bills,
  PO lines, POs, contracts and vendors are deleted by the retention-expiry handler after the financial retention.
- Seed: Green Park is on STARTER, which lacks every `procurement.*` / `assets.*` feature, so it gets no vendor data (the spec says "two
  vendors, one asset"). Sky Heights (PREMIUM) gets the full 7.11 set.
- Route-level plan checks for optional fields (`featureWhen`): KYC on vendor create/patch, comparison sheet, AMC link, lifecycle cost,
  statutory, meter PM, checklists, rating. The spec says "needs <feature>" on the field, and these checks implement that as `402`.
- `GET /utility-meters` also accepts `assetId`. Work order detail adds `meterReadingRequired`. Response additions requested by the FE are
  marked in section 3.
- The work app (`/api/v1/work/*`) is module 28's. This module exposes only the 8.11 service functions.
- 21.4: `workOrders.createFromTicket` takes an optional `dueAt`; without it the due time follows the priority (P1 4 h, P2 24 h, P3 72 h,
  P4 168 h). The seed work order "Lift 2 stopped" is ad hoc BREAKDOWN on LIFT-002, because module 15 seeds no P1 demo ticket to link.

- Support access on the bank reveal (8.1.3, T21-12): the spec says support sessions get `404 VENDOR_NOT_FOUND`. The route declares
  `routeMeta({ noSupportAccess: true })`, and module 05 (6.4, US-05-07) answers every such route with `403 SUPPORT_ROUTE_FORBIDDEN`
  (modules 08, 09, 13 and 17 do the same), so the reveal answers 403 too. Nothing is revealed or audited.
- Production ports: only module 01 `files` is still a placeholder (module 01's files service is not built; modules 15 to 20 have the
  same check). The `renderer` defaults are the real PDFs: PO (`vendors.po.pdf.ts`) and QR tag sheet (`vendors.assets.qrsheet.ts`,
  `A4_24` = 3 × 8 tags, `A4_8` = 2 × 4 tags per A4 page).
- Work order completion readings (8.7.5) go through 21.5's `insertReading` (flags HIGH / ZERO, order and decrease checks, error field
  `meterReadingMilli`) and queue `vendors:pm-generate` `{ meterIds }` after commit like any other reading.

- Part 21.1 (DONE on `tmp/21-1-be`): rows 1–18, D1, D2, jobs `kyc-expiry` (vendor part, `registerVendorsVendorJobs`) and
  `contract-reminders`, seeders `vendors` and `contracts`. For other parts: `assertVendorActive(vendor)` and `kycExpiryCheck(ctx, vendor)`
  (BR-21-10 / BR-21-11, returns the `VENDOR_KYC_EXPIRED` warning or throws) are exported from `vendors.vendors.service.ts` (PO submit uses
  them); 21.4 adds its warranty reminders to the `kyc-expiry` processor in `vendors.vendors.jobs.ts`. Choices: contract `assetIds` set
  `assets.amcContractId` when the contract is saved (DRAFT too; the table has no other place for the list) and are cleared on delete;
  the portal invite gets the user with module 02 `users.ensureInvitedUser` (not `findOrCreateByMobile`, which is for sign-up only) and a
  pending invitation is revoked with module 03 `revokeInvitationRow` in the same transaction; DELETE of a vendor with portal ENABLED is
  `409 PORTAL_ACCESS_ACTIVE` (8.1.4 table) and frees `portalUserId`; vendor detail adds `portalUserId`, `statusReason`, `statusChangedAt`,
  `createdAt`, `updatedAt`; contract `reminderDays` is answered as `number[]` (descending) and `daysToExpiry` is always a number
  (negative after the end); job-maintained columns (`kycHasExpired`, `kycNextExpiryOn`, `lastReminderDays`) do not bump `version`.

## 7. Open questions

1. Can a single Facility Manager approve readings they recorded? Today: yes, with no maker-checker on readings (section 17).
2. TDS section codes and thresholds under the Income-tax Act 2025 need a CA's confirmation. They are data in `vendors.tds.ts` with
   effective dates.
3. GST rates 12 % and 28 % stay allowed for older bills (section 17).
4. The module 23 compliance port names: the spec says `compliance.upsertFromSource` / `closeFromSource`. The foundation port is
   `upsertForAsset` / `closeForAsset` and module 23 adapts to it when it registers.
5. `vendors.readings_flagged` daily digest: no job is named for it in 9.1. 21.5 sends it from `pm-generate`'s daily run (05:00).
6. (21.4) Module 15's `helpdeskHooks.onWorkOrderCompleted` acts as the system actor and tries START on an ASSIGNED ticket, which only ADMIN or
   ASSIGNEE may do, so verifying a ticket work order fails with `TICKET_INVALID_TRANSITION` (rolled back) unless the ticket was started first.
   Module 15 should allow the system actor or skip START. `vendors.ticket.test.ts` starts the ticket as the admin to work around it.
