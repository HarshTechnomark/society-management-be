import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './governance.constants';
import { ballotLimit, feature, featureWhen, h, noStore, society, stepUp, v } from './governance.http';
import * as ps from './governance.polls.service';
import * as s from './governance.polls.validation';

/**
 * Part 22.3 routes: polls, roll, results, export, poll proxies, resident polls and ballots (8.1 rows 44–59). The ballot route has NO
 * `idempotency()` (BR-22-76) and a 10 a minute limit. FORMAL early close: step-up in the service (README D18).
 */
export const governancePollRoutes = Router();
const r = governancePollRoutes;
const polls = (mode?: 'read') => feature(ENT.polls, mode);
/** Body-dependent plan checks of 8.6 (FORMAL, eligibility rules, AGM attachment). */
const bodyFeatures = [
  featureWhen(ENT.sealedFormal, req => v(req).body.pollKind === 'FORMAL'),
  featureWhen(ENT.eligibilityRules, req => !!v(req).body.eligibilityRules),
  featureWhen(ENT.agmEVoting, req => v(req).body.agendaItemId !== undefined),
];

r.get(
  '/polls',
  society(),
  can(PERM.pollsView),
  polls('read'),
  validate({ query: s.pollList }),
  h(async (req, res) => {
    const out = await ps.listPolls(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/polls',
  society(),
  can(PERM.pollsCreate),
  polls(),
  validate({ body: s.pollCreate }),
  ...bodyFeatures,
  idempotency(),
  h(async (req, res) => created(res, await ps.createPoll(req.ctx, v(req).body), 'Poll saved as draft')),
);
r.get(
  '/polls/:id',
  society(),
  can(PERM.pollsView),
  polls('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ps.pollDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/polls/:id',
  society(),
  can(PERM.pollsEdit),
  polls(),
  validate({ params: s.idParam, body: s.pollPatch }),
  ...bodyFeatures,
  h(async (req, res) => ok(res, await ps.patchPoll(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/polls/:id',
  society(),
  can(PERM.pollsEdit),
  polls(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await ps.deletePoll(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/polls/:id/roll-preview',
  society(),
  can(PERM.pollsCreate),
  polls(),
  validate({ params: s.idParam, body: s.empty }),
  h(async (req, res) => ok(res, await ps.rollPreview(req.ctx, v(req).params.id))),
);
r.post(
  '/polls/:id/publish',
  society(),
  can(PERM.pollsApprove),
  polls(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) =>
    ok(res, await ps.publishPoll(req.ctx, v(req).params.id, v(req).body.version), 'Poll published'),
  ),
);
r.post(
  '/polls/:id/close',
  society(),
  can(PERM.pollsEdit),
  polls(),
  validate({ params: s.idParam, body: s.pollClose }),
  h(async (req, res) => ok(res, await ps.closePoll(req.ctx, v(req).params.id, v(req).body), 'Poll closed')),
);
r.post(
  '/polls/:id/cancel',
  society(),
  can(PERM.pollsEdit),
  polls(),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) =>
    ok(res, await ps.cancelPoll(req.ctx, v(req).params.id, v(req).body), 'Poll cancelled'),
  ),
);
r.get(
  '/polls/:id/roll',
  society(),
  can(PERM.pollsView),
  polls('read'),
  validate({ params: s.idParam, query: s.rollList }),
  h(async (req, res) => {
    const out = await ps.pollRoll(req.ctx, v(req).params.id, v(req).query);
    return ok(res, { rows: out.data, turnout: out.turnout, pagination: out.pagination });
  }),
);
r.get(
  '/polls/:id/results',
  society(),
  can(PERM.pollsView),
  polls('read'),
  validate({ params: s.idParam }),
  noStore,
  h(async (req, res) => ok(res, await ps.pollResults(req.ctx, v(req).params.id))),
);
r.post(
  '/polls/:id/results/publish',
  society(),
  can(PERM.pollsApprove),
  polls(),
  validate({ params: s.idParam, body: s.empty }),
  h(async (req, res) => ok(res, await ps.publishPollResults(req.ctx, v(req).params.id), 'Results published')),
);
r.get(
  '/polls/:id/export',
  society(),
  can(PERM.pollsApprove),
  polls('read'),
  validate({ params: s.idParam }),
  stepUp(),
  noStore,
  h(async (req, res) => {
    const out = await ps.exportPoll(req.ctx, v(req).params.id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    return res.status(200).send(out.csv);
  }),
);
r.post(
  '/polls/:id/roll/:voteId/proxy/verify',
  society(),
  can(PERM.pollsEdit),
  feature(ENT.proxyVoting),
  validate({ params: s.voteParam, body: s.proxyVerify }),
  h(async (req, res) =>
    ok(res, await ps.verifyPollProxy(req.ctx, v(req).params.id, v(req).params.voteId, v(req).body)),
  ),
);

// ------------------------------------------------------------------ resident
r.get(
  '/me/polls',
  society(),
  can(PERM.residentView),
  polls('read'),
  validate({ query: s.myPollList }),
  h(async (req, res) => {
    const out = await ps.myPolls(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/polls/:id',
  society(),
  can(PERM.residentView),
  polls('read'),
  validate({ params: s.idParam }),
  noStore,
  h(async (req, res) => ok(res, await ps.myPoll(req.ctx, v(req).params.id))),
);
r.post(
  '/me/polls/:id/votes',
  society(),
  can(PERM.residentView),
  polls(),
  validate({ params: s.idParam, body: s.ballot }),
  ballotLimit,
  noStore,
  h(async (req, res) =>
    ok(res, await ps.castPollVote(req.ctx, v(req).params.id, v(req).body), 'Vote recorded'),
  ),
);
r.post(
  '/me/polls/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam, body: s.proxyAppoint }),
  h(async (req, res) =>
    ok(res, await ps.appointPollProxy(req.ctx, v(req).params.id, v(req).body), 'Proxy submitted'),
  ),
);
r.delete(
  '/me/polls/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ps.withdrawPollProxy(req.ctx, v(req).params.id), 'Proxy withdrawn')),
);
