import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/response';
import { gateDevice } from '../gate/gate.middleware';
import { ENT } from './communication.constants';
import { gateNotices } from './communication.gate.notices';

/**
 * Module 16 read for the guard console (spec 27 F20 and section 17): `GET /gate/notices`, the last 20 notices addressed to guards or staff, text
 * only. Order: society marker, permission (403), paired device (401, module 17 `gateDevice`), entitlement (read mode), validate (no query keys).
 */
export const communicationGateRoutes = Router();

communicationGateRoutes.get(
  '/gate/notices',
  societyMiddleware(),
  can('gate.visitors.view'),
  gateDevice(),
  feature(ENT.composer, { mode: 'read' }),
  validate({ query: z.object({}).strict() }),
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await gateNotices(req.ctx.society!.id));
  }),
);
