import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './documents.constants';
import { feature, h, noStore, noSupport, society, stepUp, v } from './documents.http';
import * as c from './documents.validation';
import * as s from './documents.rulebook.validation';
import * as rb from './documents.rulebook.service';
import * as vs from './documents.violations.service';

/**
 * Part 23.4 routes: rule book and violations, resident rule book and violations (8.8, 8.9).
 * Literal sub-paths come before `:id` siblings. Foundation: every handler answers `501 NOT_IMPLEMENTED` until the part fills its service.
 */
export const documentsRulebookRoutes = Router();
const r = documentsRulebookRoutes;

r.get(
  '/rules',
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ query: s.ruleList }),
  h(async (req, res) => {
    const out = await rb.listRules(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/rules',
  society(),
  can(PERM.rulesCreate),
  feature(ENT.ruleBook),
  validate({ body: s.ruleCreate }),
  idempotency(),
  h(async (req, res) => created(res, await rb.createRule(req.ctx, v(req).body), 'Rule saved as draft')),
);
r.get(
  '/rules/:id',
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await rb.ruleDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/rules/:id',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.rulePatch }),
  h(async (req, res) => ok(res, await rb.patchRule(req.ctx, v(req).params.id, v(req).body), 'Rule saved')),
);
r.delete(
  '/rules/:id',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.ruleDelete }),
  h(async (req, res) => {
    await rb.deleteRule(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/rules/:id/new-version',
  society(),
  can(PERM.rulesCreate),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: c.empty }),
  h(async (req, res) =>
    created(res, await rb.newRuleVersion(req.ctx, v(req).params.id), 'New draft created'),
  ),
);
r.post(
  '/rules/:id/publish',
  society(),
  can(PERM.rulesApprove),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.rulePublish }),
  h(async (req, res) =>
    ok(res, await rb.publishRule(req.ctx, v(req).params.id, v(req).body), 'Rule published'),
  ),
);
r.post(
  '/rules/:id/retire',
  society(),
  can(PERM.rulesApprove),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.ruleRetire }),
  h(async (req, res) =>
    ok(res, await rb.retireRule(req.ctx, v(req).params.id, v(req).body.reason), 'Rule retired'),
  ),
);
r.get(
  '/rules/:id/ack-summary',
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await rb.ackSummary(req.ctx, v(req).params.id))),
);
r.get(
  '/me/rule-book',
  society(),
  can(PERM.residentView),
  feature(ENT.ruleBook, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await rb.myRuleBook(req.ctx))),
);
r.get(
  '/rule-violations',
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ query: s.violationList }),
  h(async (req, res) => {
    const out = await vs.listViolations(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/rule-violations',
  society(),
  can(PERM.rulesCreate),
  feature(ENT.ruleBook),
  validate({ body: s.violationCreate }),
  idempotency(),
  h(async (req, res) => created(res, await vs.createViolation(req.ctx, v(req).body), 'Violation recorded')),
);
r.get(
  '/rule-violations/:id',
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await vs.violationDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/rule-violations/:id',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.violationPatch }),
  h(async (req, res) =>
    ok(res, await vs.patchViolation(req.ctx, v(req).params.id, v(req).body), 'Violation saved'),
  ),
);
r.post(
  '/rule-violations/:id/notice',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.noticeBody }),
  h(async (req, res) => ok(res, await vs.sendNotice(req.ctx, v(req).params.id, v(req).body), 'Notice sent')),
);
r.post(
  '/rule-violations/:id/response',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.responseBody }),
  h(async (req, res) =>
    ok(res, await vs.recordResponse(req.ctx, v(req).params.id, v(req).body.text), 'Response recorded'),
  ),
);
r.post(
  '/rule-violations/:id/hearing',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.hearingBody }),
  h(async (req, res) =>
    ok(res, await vs.scheduleHearing(req.ctx, v(req).params.id, v(req).body), 'Hearing scheduled'),
  ),
);
r.post(
  '/rule-violations/:id/decision',
  society(),
  can(PERM.rulesApprove),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.decisionBody }),
  stepUp(),
  idempotency(),
  h(async (req, res) =>
    ok(res, await vs.decide(req.ctx, v(req).params.id, v(req).body), 'Decision recorded'),
  ),
);
r.post(
  '/rule-violations/:id/appeal',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.appealBody }),
  h(async (req, res) =>
    ok(res, await vs.fileAppeal(req.ctx, v(req).params.id, v(req).body.text), 'Appeal filed'),
  ),
);
r.post(
  '/rule-violations/:id/appeal-decision',
  society(),
  can(PERM.rulesApprove),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.appealDecisionBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await vs.decideAppeal(req.ctx, v(req).params.id, v(req).body), 'Appeal decided'),
  ),
);
r.post(
  '/rule-violations/:id/waive',
  society(),
  can(PERM.rulesEdit),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.waiveBody }),
  h(async (req, res) =>
    ok(res, await vs.requestWaiver(req.ctx, v(req).params.id, v(req).body), 'Waiver sent for approval'),
  ),
);
r.get(
  '/rule-violations/:id/evidence/:fileId/download-url',
  noSupport(),
  society(),
  can(PERM.rulesView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.fileParam, query: c.empty }),
  noStore,
  h(async (req, res) =>
    ok(res, await vs.evidenceDownloadUrl(req.ctx, v(req).params.id, v(req).params.fileId)),
  ),
);
r.get(
  '/me/violations',
  society(),
  can(PERM.residentView),
  feature(ENT.ruleBook, 'read'),
  validate({ query: s.myViolationList }),
  h(async (req, res) => {
    const out = await vs.myViolations(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/violations/:id',
  society(),
  can(PERM.residentView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await vs.myViolationDetail(req.ctx, v(req).params.id))),
);
r.post(
  '/me/violations/:id/response',
  society(),
  can(PERM.residentCreate),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.responseBody }),
  h(async (req, res) =>
    ok(res, await vs.respondMine(req.ctx, v(req).params.id, v(req).body.text), 'Response sent'),
  ),
);
r.post(
  '/me/violations/:id/appeal',
  society(),
  can(PERM.residentCreate),
  feature(ENT.ruleBook),
  validate({ params: c.idParam, body: s.appealBody }),
  h(async (req, res) =>
    ok(res, await vs.appealMine(req.ctx, v(req).params.id, v(req).body.text), 'Appeal filed'),
  ),
);
r.get(
  '/me/violations/:id/evidence/:fileId/download-url',
  noSupport(),
  society(),
  can(PERM.residentView),
  feature(ENT.ruleBook, 'read'),
  validate({ params: c.fileParam, query: c.empty }),
  noStore,
  h(async (req, res) =>
    ok(res, await vs.myEvidenceDownloadUrl(req.ctx, v(req).params.id, v(req).params.fileId)),
  ),
);
