import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './governance.constants';
import { ballotLimit, feature, h, noStore, society, stepUp, v } from './governance.http';
import * as es from './governance.elections.service';
import * as s from './governance.elections.validation';

/**
 * Part 22.4 routes: elections, nominations, officer desk, resident elections and ballots (8.1 rows 60–80). Officer routes carry
 * `governance.elections.view` and the service checks the assignment (`403 NOT_RETURNING_OFFICER`, README D16). The ballot route has NO
 * `idempotency()` (BR-22-76). `/officer/roll/refresh` is declared before `/officer/roll/:voteId`.
 */
export const governanceElectionRoutes = Router();
const r = governanceElectionRoutes;
const el = (mode?: 'read') => feature(ENT.elections, mode);
const officer = () => can(PERM.electionsView);

r.get(
  '/elections',
  society(),
  can(PERM.electionsView),
  el('read'),
  validate({ query: s.electionList }),
  h(async (req, res) => {
    const out = await es.listElections(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/elections',
  society(),
  can(PERM.electionsCreate),
  el(),
  validate({ body: s.electionCreate }),
  idempotency(),
  h(async (req, res) =>
    created(res, await es.createElection(req.ctx, v(req).body), 'Election saved as draft'),
  ),
);
r.get(
  '/elections/:id',
  society(),
  can(PERM.electionsView),
  el('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await es.electionDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/elections/:id',
  society(),
  can(PERM.electionsEdit),
  el(),
  validate({ params: s.idParam, body: s.electionPatch }),
  h(async (req, res) => ok(res, await es.patchElection(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/elections/:id',
  society(),
  can(PERM.electionsEdit),
  el(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await es.deleteElection(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/elections/:id/announce',
  society(),
  can(PERM.electionsApprove),
  el(),
  validate({ params: s.idParam, body: s.versionOnly }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await es.announceElection(req.ctx, v(req).params.id, v(req).body.version), 'Election announced'),
  ),
);
r.post(
  '/elections/:id/cancel',
  society(),
  can(PERM.electionsApprove),
  el(),
  validate({ params: s.idParam, body: s.reasonBody }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await es.cancelElection(req.ctx, v(req).params.id, v(req).body), 'Election cancelled'),
  ),
);
r.get(
  '/elections/:id/roll',
  society(),
  can(PERM.electionsView),
  el('read'),
  validate({ params: s.idParam, query: s.rollList }),
  h(async (req, res) => {
    const out = await es.electionRoll(req.ctx, v(req).params.id, v(req).query);
    return ok(res, { rows: out.data, turnout: out.turnout, pagination: out.pagination });
  }),
);
r.get(
  '/elections/:id/candidates',
  society(),
  can(PERM.electionsView),
  el('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await es.electionCandidates(req.ctx, v(req).params.id))),
);
r.get(
  '/elections/:id/results',
  society(),
  can(PERM.electionsView),
  el('read'),
  validate({ params: s.idParam }),
  noStore,
  h(async (req, res) => ok(res, await es.electionResults(req.ctx, v(req).params.id))),
);
r.get(
  '/elections/:id/sponsors',
  society(),
  can(PERM.electionsEdit),
  el('read'),
  validate({ params: s.idParam, query: s.sponsorList }),
  h(async (req, res) => ok(res, await es.electionSponsors(req.ctx, v(req).params.id, v(req).query))),
);
r.post(
  '/elections/:id/nominations',
  society(),
  can(PERM.electionsEdit),
  el(),
  validate({ params: s.idParam, body: s.paperNomination }),
  h(async (req, res) => created(res, await es.paperNomination(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ officer desk
r.post(
  '/elections/:id/officer/roll/refresh',
  society(),
  officer(),
  el(),
  validate({ params: s.idParam, body: s.empty }),
  h(async (req, res) => ok(res, await es.officerRefreshRoll(req.ctx, v(req).params.id))),
);
r.post(
  '/elections/:id/officer/roll',
  society(),
  officer(),
  el(),
  validate({ params: s.idParam, body: s.rollAdd }),
  h(async (req, res) => created(res, await es.officerAddRoll(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/elections/:id/officer/roll/:voteId',
  society(),
  officer(),
  el(),
  validate({ params: s.voteParam, body: s.rollEdit }),
  h(async (req, res) =>
    ok(res, await es.officerEditRoll(req.ctx, v(req).params.id, v(req).params.voteId, v(req).body)),
  ),
);
r.post(
  '/elections/:id/officer/scrutinise/:candidateId',
  society(),
  officer(),
  el(),
  validate({ params: s.candidateParam, body: s.scrutinise }),
  h(async (req, res) =>
    ok(res, await es.officerScrutinise(req.ctx, v(req).params.id, v(req).params.candidateId, v(req).body)),
  ),
);
r.post(
  '/elections/:id/officer/proxy/:voteId/verify',
  society(),
  officer(),
  feature(ENT.proxyVoting),
  validate({ params: s.voteParam, body: s.proxyVerify }),
  h(async (req, res) =>
    ok(res, await es.officerVerifyProxy(req.ctx, v(req).params.id, v(req).params.voteId, v(req).body)),
  ),
);
r.post(
  '/elections/:id/officer/count',
  society(),
  officer(),
  el(),
  validate({ params: s.idParam, body: s.empty }),
  noStore,
  h(async (req, res) => ok(res, await es.officerCount(req.ctx, v(req).params.id))),
);
r.post(
  '/elections/:id/officer/tie-break',
  society(),
  officer(),
  el(),
  validate({ params: s.idParam, body: s.tieBreak }),
  h(async (req, res) => ok(res, await es.officerTieBreak(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/elections/:id/officer/declare',
  society(),
  officer(),
  el(),
  validate({ params: s.idParam, body: s.empty }),
  stepUp(),
  h(async (req, res) => ok(res, await es.officerDeclare(req.ctx, v(req).params.id), 'Results declared')),
);

// ------------------------------------------------------------------ resident
r.get(
  '/me/elections',
  society(),
  can(PERM.residentView),
  el('read'),
  validate({ query: s.myElectionList }),
  h(async (req, res) => {
    const out = await es.myElections(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/elections/:id',
  society(),
  can(PERM.residentView),
  el('read'),
  validate({ params: s.idParam }),
  noStore,
  h(async (req, res) => ok(res, await es.myElection(req.ctx, v(req).params.id))),
);
r.post(
  '/me/elections/:id/nominations',
  society(),
  can(PERM.residentCreate),
  el(),
  validate({ params: s.idParam, body: s.myNomination }),
  h(async (req, res) =>
    created(res, await es.myNominate(req.ctx, v(req).params.id, v(req).body), 'Nomination filed'),
  ),
);
r.post(
  '/me/elections/:id/nominations/:candidateId/consent',
  society(),
  can(PERM.residentCreate),
  el(),
  validate({ params: s.candidateParam, body: s.consent }),
  h(async (req, res) =>
    ok(res, await es.sponsorConsent(req.ctx, v(req).params.id, v(req).params.candidateId, v(req).body)),
  ),
);
r.post(
  '/me/elections/:id/nominations/:candidateId/withdraw',
  society(),
  can(PERM.residentCreate),
  el(),
  validate({ params: s.candidateParam, body: s.empty }),
  h(async (req, res) =>
    ok(
      res,
      await es.withdrawNomination(req.ctx, v(req).params.id, v(req).params.candidateId),
      'Nomination withdrawn',
    ),
  ),
);
r.post(
  '/me/elections/:id/votes',
  society(),
  can(PERM.residentView),
  el(),
  validate({ params: s.idParam, body: s.ballot }),
  ballotLimit,
  noStore,
  h(async (req, res) =>
    ok(res, await es.castElectionBallot(req.ctx, v(req).params.id, v(req).body), 'Ballot recorded'),
  ),
);
r.post(
  '/me/elections/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam, body: s.proxyAppoint }),
  h(async (req, res) =>
    ok(res, await es.appointElectionProxy(req.ctx, v(req).params.id, v(req).body), 'Proxy submitted'),
  ),
);
r.delete(
  '/me/elections/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam }),
  h(async (req, res) =>
    ok(res, await es.withdrawElectionProxy(req.ctx, v(req).params.id), 'Proxy withdrawn'),
  ),
);
