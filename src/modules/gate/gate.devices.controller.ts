import type { Request, RequestHandler, Response } from 'express';
import { env } from '../../lib/env';
import { asyncHandler } from '../../utils/asyncHandler';
import { pageMeta } from '../../utils/pagination';
import { created, ok, okList } from '../../utils/response';
import { DEVICE_COOKIE } from './gate.devices.validation';
import {
  createDevice,
  heartbeat,
  issuePairingCode,
  listDevices,
  pairDevice,
  resetPin,
  revokeDevice,
  updateDevice,
} from './gate.devices.service';
import { deviceCookieOf, deviceOf } from './gate.middleware';

/** Part 17.1 device routes (8.3, 8.13.1, 8.13.2). The device cookie is set here (BR-17-4); services never touch `res`. */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

/** BR-17-4: HttpOnly, Secure, SameSite=Strict, Path=/api/v1/gate, 180 days. */
export function setDeviceCookie(res: Response, token: string): void {
  res.cookie(DEVICE_COOKIE.name, token, {
    httpOnly: true,
    secure: env().COOKIE_SECURE,
    sameSite: 'strict',
    path: DEVICE_COOKIE.path,
    maxAge: DEVICE_COOKIE.maxAgeMs,
  });
}

export const devicesController = {
  pair: h(async (req, res) => {
    const r = await pairDevice(req.ctx, v(req).body);
    setDeviceCookie(res, r.token);
    return ok(res, r.data, 'Device paired');
  }),
  heartbeat: h(async (req, res) => {
    const r = await heartbeat(req.ctx, deviceOf(res), v(req).body);
    const token = deviceCookieOf(req);
    if (token) setDeviceCookie(res, token);
    return ok(res, r);
  }),
  list: h(async (req, res) => {
    const rows = await listDevices(req.ctx, v(req).query);
    return okList(res, rows, pageMeta(1, Math.max(rows.length, 1), rows.length));
  }),
  create: h(async (req, res) => created(res, await createDevice(req.ctx, v(req).body), 'Device added')),
  update: h(async (req, res) =>
    ok(res, await updateDevice(req.ctx, v(req).params.id, v(req).body), 'Device updated'),
  ),
  pairingCode: h(async (req, res) =>
    ok(res, await issuePairingCode(req.ctx, v(req).params.id, v(req).body), 'New pairing code'),
  ),
  resetPin: h(async (req, res) =>
    ok(res, await resetPin(req.ctx, v(req).params.id, v(req).body), 'PIN removed from the device'),
  ),
  revoke: h(async (req, res) =>
    ok(res, await revokeDevice(req.ctx, v(req).params.id, v(req).body), 'Device revoked'),
  ),
};
