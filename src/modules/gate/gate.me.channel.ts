import { User, VisitorEntry } from '../../models';
import { logger } from '../../lib/logger';
import { AppError } from '../../utils/errors';
import type { Ctx, SystemCtx } from '../../types/context';
import { computeAccess } from '../access-control/access-control.public';
import { residents } from '../residents/residents.public';
import { ERR, PERM } from './gate.constants';
import { gateTx, societyCtx } from './gate.shared';
import { decideByResident } from './gate.visitors.core';

/**
 * 8.15 `visitorEntries.decideFromChannel` (module 16 or 29 WhatsApp button replies): BR-17-19 with `decisionSource = WHATSAPP` after checking that
 * the user is one of the unit's `visitorApproverUserIds` and holds `resident.visitors.approve` (module 03 `computeAccess`). Errors come back as codes,
 * never thrown to the webhook: `{ status: 'APPLIED', ... }` or `{ status: 'REJECTED', code }`.
 */
export async function decideFromChannel(
  _ctx: SystemCtx,
  input: {
    societyId: number;
    entryId: number;
    userId: number;
    decision: 'APPROVE' | 'DENY';
    channel: 'WHATSAPP';
  },
): Promise<{ status: string; code?: string; entryStatus?: string }> {
  const rejected = (code: string) => ({ status: 'REJECTED', code });
  try {
    const e = await VisitorEntry.findOne({
      where: { id: input.entryId, societyId: input.societyId },
      attributes: ['id', 'unitId', 'status'],
    });
    if (!e || !e.unitId) return rejected(ERR.entryNotFound);
    const approvers = await residents.visitorApproverUserIds(input.societyId, e.unitId);
    if (!approvers.includes(input.userId)) return rejected(ERR.entryNotFound);
    const access = await computeAccess(input.societyId, input.userId);
    if (access.status !== 'ACTIVE' || !access.permissions.includes(PERM.residentVisitorsApprove))
      return rejected(ERR.permissionDenied);
    const user = await User.findByPk(input.userId, {
      attributes: ['id', 'name', 'mobile', 'email', 'status'],
    });
    if (!user) return rejected(ERR.permissionDenied);
    const base = await societyCtx(input.societyId, 'gate-channel');
    const ctx: Ctx = {
      ...base,
      user: {
        id: user.id!,
        name: user.name ?? 'Resident',
        mobile: null,
        email: null,
        platformRoleId: null,
        status: 'ACTIVE',
      } as Ctx['user'],
      actorRoleKey: access.roleKey ?? 'resident',
      permissions: new Set(access.permissions),
      unitIds: [e.unitId],
    };
    const dto = await gateTx(t =>
      decideByResident(ctx, input.entryId, { decision: input.decision, source: 'WHATSAPP' }, t),
    );
    return { status: 'APPLIED', entryStatus: dto.status };
  } catch (err) {
    if (err instanceof AppError) return rejected(err.code);
    logger.error({ err, entryId: input.entryId }, 'gate decideFromChannel failed');
    return rejected('INTERNAL_ERROR');
  }
}
