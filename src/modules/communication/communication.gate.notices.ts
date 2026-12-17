import { Op } from 'sequelize';
import { Notice, Role, sequelize } from '../../models';
import { now } from '../../lib/clock';

/** Module 27 F20 / spec 27 section 17: at most this many notices go to the guard console. */
export const GATE_NOTICES_MAX = 20;

/** One item of `GET /gate/notices`: text only, no author, no receipts, no attachments, no personal data. */
export interface GateNoticeDto {
  id: number;
  title: string;
  bodyText: string;
  category: string;
  priority: string;
  isPinned: boolean;
  publishedAt: string | null;
  expiresAt: string | null;
}

/** Role scopes whose holders count as "guards or staff" in a ROLES audience (module 03 roles: `guard` is `gate`, staff roles are `work`). */
const GUARD_STAFF_SCOPES = ['gate', 'work'] as const;

/**
 * Module 16 read for the guard console (spec 27 F20, section 17 "NEW items for other modules"): the last 20 PUBLISHED, not expired notices whose
 * audience (BR-16-3) is `ROLES` and names at least one role of this society with the `gate` or `work` scope. Resident-only audiences (`ALL`,
 * `BUILDINGS`, `UNITS`) and committee-only role lists are left out. Sorted `publishedAt` desc, then `id` desc.
 */
export async function gateNotices(societyId: number): Promise<GateNoticeDto[]> {
  const roles = await Role.findAll({
    where: { societyId, scope: { [Op.in]: [...GUARD_STAFF_SCOPES] } },
    attributes: ['key'],
  });
  const keys = new Set(roles.map(r => r.key));
  if (!keys.size) return [];
  const at = now();
  const rows = await Notice.findAll({
    where: {
      societyId,
      status: 'PUBLISHED',
      audienceType: 'ROLES',
      [Op.and]: [
        { [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: at } }] },
        sequelize.where(
          sequelize.fn('JSON_OVERLAPS', sequelize.col('audienceRoleKeys'), JSON.stringify([...keys])),
          1,
        ),
      ],
    },
    attributes: ['id', 'title', 'bodyText', 'category', 'priority', 'isPinned', 'publishedAt', 'expiresAt'],
    order: [
      ['publishedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: GATE_NOTICES_MAX,
  });
  return rows.map(n => ({
    id: n.id!,
    title: n.title,
    bodyText: n.bodyText,
    category: n.category,
    priority: n.priority,
    isPinned: Boolean(n.isPinned),
    publishedAt: n.publishedAt ? n.publishedAt.toISOString() : null,
    expiresAt: n.expiresAt ? n.expiresAt.toISOString() : null,
  }));
}
