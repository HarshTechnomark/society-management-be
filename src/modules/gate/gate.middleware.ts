import type { Request, RequestHandler, Response } from 'express';
import { GuardDevice } from '../../models';
import { AppError, UnauthorizedError } from '../../utils/errors';
import { getSocietyInfo } from '../access-control/access-control.access';
import { societyStateGuard } from '../societies/societies.guard';
import { ERR, LIMITS } from './gate.constants';
import { deviceTokenHash } from './gate.crypto';
import type { GateSite } from './gate.types';

/** The paired device of a gate request (set by `gateDevice`). */
export interface GateDeviceInfo {
  id: number;
  societyId: number;
  name: string;
  gateNodeId: number | null;
}

const notPaired = () =>
  new UnauthorizedError(ERR.deviceNotPaired, 'This browser is not a paired gate device');
const revoked = () => new UnauthorizedError(ERR.deviceRevoked, 'This gate device was revoked');

/** The raw `sa_gate_device` cookie (cookie-parser) or null. */
export const deviceCookieOf = (req: Request): string | null => {
  const c = (req as Request & { cookies?: Record<string, string> }).cookies?.[LIMITS.deviceCookie];
  return typeof c === 'string' && c.length > 0 ? c : null;
};

/** Resolves the device of a cookie value: the row, or a `401` (`DEVICE_NOT_PAIRED` / `DEVICE_REVOKED`). */
export async function deviceForToken(token: string | null): Promise<GuardDevice> {
  if (!token) throw notPaired();
  const row = await GuardDevice.findOne({ where: { deviceTokenHash: deviceTokenHash(token) } });
  if (!row) throw notPaired();
  if (row.status === 'REVOKED') throw revoked();
  if (row.status !== 'ACTIVE') throw notPaired();
  return row;
}

/**
 * BR-17-1: every `/api/v1/gate/*` route of module 17 except `POST /gate/devices/pair` runs this after `societyMiddleware()`. The cookie must hash to an
 * ACTIVE device of the session's society (another society's device is `DEVICE_NOT_PAIRED`, T17-32 / section 13 isolation).
 *
 * `{ sessionless: true }` (`GET /gate/shift/guards`, `POST /gate/shift/login`): no user session; the society comes from the device row and the module 05
 * state guard runs here (`423 SOCIETY_CLOSED`; `routeMeta({ suspended: 'allow' })` placed before it is honoured). It fills `req.ctx.society`.
 */
export const gateDevice =
  (opts: { sessionless?: boolean } = {}): RequestHandler =>
  async (req, res, next) => {
    try {
      const device = await deviceForToken(deviceCookieOf(req));
      if (opts.sessionless) {
        const society = await getSocietyInfo(device.societyId);
        if (!society) throw notPaired();
        const blocked = societyStateGuard({
          status: society.status,
          method: req.method,
          policy: req.routePolicy ?? {},
        });
        if (blocked) throw blocked;
        req.ctx.society = society;
      } else if (!req.ctx.society || req.ctx.society.id !== device.societyId) throw notPaired();
      res.locals.gateDevice = {
        id: device.id,
        societyId: device.societyId,
        name: device.name,
        gateNodeId: device.gateNodeId,
      } satisfies GateDeviceInfo;
      next();
    } catch (err) {
      next(err as AppError);
    }
  };

/** The device set by `gateDevice` (throws when the middleware did not run: a programming error). */
export function deviceOf(res: Response): GateDeviceInfo {
  const d = res.locals.gateDevice as GateDeviceInfo | undefined;
  if (!d) throw new Error('gateDevice middleware did not run');
  return d;
}
/** `GateSite` of a gate request (device and its gate). */
export const siteOf = (res: Response): GateSite => {
  const d = deviceOf(res);
  return { deviceId: d.id, gateNodeId: d.gateNodeId };
};
/** Admin and resident callers act from no device. */
export const NO_SITE: GateSite = { deviceId: null, gateNodeId: null };
