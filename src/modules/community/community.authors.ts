import { Op, type Transaction } from 'sequelize';
import { Resident, SocietyMember, Unit, User } from '../../models';
import type { Ctx } from '../../types/context';
import { TEXT } from './community.constants';
import { isModerator, societyIdOf } from './community.access';
import type { CommunitySettings } from './community.settings';

/**
 * Author display of module 26 (8.0 `AuthorDto`, BR-26-9, 58, 59, 61). Names come from the module 09 resident record of the society
 * (fallback: the user name); directory privacy is the resident's `directoryVisible`.
 *
 * - normal:          "Priya S." + flat label of the content's unit when `community.showFlatLabel` is on
 * - directory off:   "A resident" + flat label when labels are on (BR-26-59; spec 13.3 says "A neighbour": BR wins, README D9)
 * - former:          "Former resident", no flat label (no ACTIVE membership in the society, or the account was anonymised)
 * - the caller:      own name always (`isMe: true`)
 * - moderators (`community.posts.view`): real names and flat labels always (BR-26-61); user ids are separate admin fields
 *
 * No phone number or e-mail is ever read here. Batch: `const authors = await authorResolver(ctx, settings).load(refs)`, then
 * `authors.get(userId, unitId)` for each row.
 */
export interface AuthorDto {
  displayName: string;
  unitLabel: string | null;
  isMe: boolean;
  former: boolean;
}
export interface AuthorRef {
  userId: number;
  unitId?: number | null;
}

/** "Priya Sharma" → "Priya S."; one word stays as it is; empty → "Resident". */
export function shortName(full: string | null | undefined): string {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Resident';
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]} ${parts[parts.length - 1]!.charAt(0).toUpperCase()}.`;
}

interface Person {
  name: string;
  directoryVisible: boolean;
  former: boolean;
}

export interface AuthorBook {
  get(userId: number, unitId?: number | null): AuthorDto;
}

export function authorResolver(
  ctx: Ctx,
  s: Pick<CommunitySettings, 'showFlatLabel'>,
  o: { moderatorView?: boolean; t?: Transaction } = {},
) {
  const moderatorView = o.moderatorView ?? isModerator(ctx);
  return {
    async load(refs: readonly AuthorRef[]): Promise<AuthorBook> {
      const societyId = societyIdOf(ctx);
      const userIds = [...new Set(refs.map(r => Number(r.userId)).filter(Boolean))];
      const unitIds = [...new Set(refs.map(r => Number(r.unitId)).filter(Boolean))];
      const [residents, users, members, units] = userIds.length
        ? await Promise.all([
            Resident.findAll({
              where: { societyId, userId: { [Op.in]: userIds } },
              attributes: ['userId', 'name', 'directoryVisible', 'status', 'anonymisedAt'],
              order: [['id', 'ASC']],
              transaction: o.t,
            }),
            User.findAll({
              where: { id: { [Op.in]: userIds } },
              attributes: ['id', 'name', 'anonymisedAt'],
              transaction: o.t,
            }),
            SocietyMember.findAll({
              where: { societyId, userId: { [Op.in]: userIds }, status: 'ACTIVE' },
              attributes: ['userId'],
              transaction: o.t,
            }),
            unitIds.length
              ? Unit.findAll({
                  where: { societyId, id: { [Op.in]: unitIds } },
                  attributes: ['id', 'label'],
                  paranoid: false,
                  transaction: o.t,
                })
              : Promise.resolve([] as Unit[]),
          ])
        : [[], [], [], [] as Unit[]];
      const active = new Set(members.map(m => Number(m.userId)));
      const userById = new Map(users.map(u => [Number(u.id), u]));
      const resByUser = new Map<number, Resident>();
      for (const r of residents) {
        const cur = resByUser.get(Number(r.userId));
        if (!cur || (cur.status !== 'ACTIVE' && r.status === 'ACTIVE')) resByUser.set(Number(r.userId), r);
      }
      const people = new Map<number, Person>();
      for (const id of userIds) {
        const u = userById.get(id);
        const r = resByUser.get(id);
        people.set(id, {
          name: shortName(r?.name ?? u?.name),
          directoryVisible: r ? Boolean(r.directoryVisible) : true,
          former: !active.has(id) || !!u?.anonymisedAt || !!r?.anonymisedAt,
        });
      }
      const labels = new Map(units.map(u => [Number(u.id), u.label]));
      const me = ctx.user?.id;
      return {
        get(userId: number, unitId?: number | null): AuthorDto {
          const isMe = Number(userId) === me;
          const p = people.get(Number(userId));
          if (!p || (p.former && !isMe))
            return { displayName: TEXT.formerResident, unitLabel: null, isMe, former: true };
          const label = unitId ? (labels.get(Number(unitId)) ?? null) : null;
          const showLabel = moderatorView || s.showFlatLabel;
          const hidden = !p.directoryVisible && !isMe && !moderatorView;
          return {
            displayName: hidden ? TEXT.hiddenResident : p.name,
            unitLabel: showLabel ? label : null,
            isMe,
            former: p.former,
          };
        },
      };
    },
  };
}
