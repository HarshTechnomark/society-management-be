import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { patrolController as c } from './gate.patrol.controller';
import { patrolSchemas as s } from './gate.patrol.validation';

/** Part 17.1 patrol routes (8.6). Premium (`visitor.guard_patrolling_with_qr_checkpoints`); GETs use the read grace. Gate writes are Allow rows. */
export const gatePatrolRoutes = Router();
const r = gatePatrolRoutes;
const society = () => societyMiddleware();
const open = () => routeMeta({ suspended: 'allow' });
const patrol = (mode?: 'read') => requireFeature(ENT.patrol as FeatureKey, mode ? { mode } : {});
const CP = '/security/patrol-checkpoints';

r.get('/gate/patrol/rounds', society(), can(PERM.gatePatrolView), gateDevice(), patrol('read'), c.gateRounds);
r.post(
  '/gate/patrol/rounds',
  open(),
  society(),
  can(PERM.gatePatrolCreate),
  gateDevice(),
  patrol(),
  validate({ body: s.adhoc }),
  idempotency(),
  c.adhoc,
);
r.post(
  '/gate/patrol/rounds/:id/start',
  open(),
  society(),
  can(PERM.gatePatrolCreate),
  gateDevice(),
  patrol(),
  validate({ params: s.idParam, body: s.start }),
  c.start,
);
r.post(
  '/gate/patrol/scans',
  open(),
  society(),
  can(PERM.gatePatrolCreate),
  gateDevice(),
  patrol(),
  validate({ body: s.scan }),
  c.scan,
);

r.get(
  CP,
  society(),
  can(PERM.guardsView),
  patrol('read'),
  validate({ query: s.checkpointList }),
  c.checkpoints,
);
r.post(
  CP,
  society(),
  can(PERM.guardsCreate),
  patrol(),
  validate({ body: s.checkpointCreate }),
  idempotency(),
  c.createCheckpoint,
);
r.patch(
  `${CP}/:id`,
  society(),
  can(PERM.guardsEdit),
  patrol(),
  validate({ params: s.idParam, body: s.checkpointUpdate }),
  c.updateCheckpoint,
);
r.post(
  `${CP}/:id/archive`,
  society(),
  can(PERM.guardsEdit),
  patrol(),
  validate({ params: s.idParam, body: s.versionOnly }),
  c.archiveCheckpoint,
);
r.post(
  `${CP}/:id/rotate-token`,
  society(),
  can(PERM.guardsEdit),
  patrol(),
  validate({ params: s.idParam, body: s.versionOnly }),
  c.rotateToken,
);
r.get('/security/patrol-plans', society(), can(PERM.guardsView), patrol('read'), c.plans);
r.put(
  '/security/patrol-plans',
  society(),
  can(PERM.guardsEdit),
  patrol(),
  validate({ body: s.plans }),
  c.savePlans,
);
r.get(
  '/security/patrol-rounds',
  society(),
  can(PERM.guardsView),
  patrol('read'),
  validate({ query: s.roundList }),
  c.rounds,
);
r.get(
  '/security/patrol-rounds/:id',
  society(),
  can(PERM.guardsView),
  patrol('read'),
  validate({ params: s.idParam }),
  c.round,
);
