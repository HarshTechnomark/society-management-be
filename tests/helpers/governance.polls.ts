import { QueryTypes, type Transaction } from 'sequelize';
import { AuditLog, Poll, PollOption, PollVote, sequelize } from '../../src/models';
import { nowMs } from '../../src/lib/clock';
import { settings } from '../../src/modules/society-setup/society-setup.public';
import type { Ctx } from '../../src/types/context';
import { idem } from './access';
import { sctx, type GovWorld } from './governance';

/** Part 22.3 test helpers: poll bodies, HTTP create + publish, owner contexts, settings, raw counters. */

export const pollBody = (o: Record<string, unknown> = {}) => ({
  title: 'Repaint the building in 2027?',
  choiceType: 'SINGLE',
  options: [{ label: 'Yes', isPassOption: true }, { label: 'No' }, { label: 'Abstain', isAbstain: true }],
  audience: 'OWNERS',
  passRule: 'SIMPLE_MAJORITY',
  opensAt: '2026-12-07T04:30:00.000Z', // the frozen "now"
  closesAt: '2026-12-09T04:30:00.000Z',
  ...o,
});

/** POST /polls (+ publish): the poll detail (`data`). Throws with the body when a call fails. */
export async function httpPoll(
  w: GovWorld,
  o: Record<string, unknown> = {},
  publish = true,
): Promise<
  { id: number; version: number; options: { id: number; label: string }[]; status: string } & Record<
    string,
    any
  >
> {
  const res = await w.c('post', '/polls', pollBody(o), { headers: idem() });
  if (res.status !== 201) throw new Error(`create ${res.status} ${JSON.stringify(res.body)}`);
  if (!publish) return res.body.data;
  const pub = await w.c('post', `/polls/${res.body.data.id}/publish`, { version: res.body.data.version });
  if (pub.status !== 200) throw new Error(`publish ${pub.status} ${JSON.stringify(pub.body)}`);
  return pub.body.data;
}

/** A resident Ctx (service-level calls). `authAgoMinutes` sets a session for the re-authentication rule (BR-22-81). */
export function ownerCtx(w: GovWorld, userId: number, o: { authAgoMinutes?: number } = {}): Ctx {
  const base = sctx(w.society, userId, { roleKey: 'owner' });
  if (o.authAgoMinutes === undefined) return base;
  return {
    ...base,
    session: {
      id: 1,
      authTime: new Date(nowMs() - o.authAgoMinutes * 60_000),
      clientApp: 'RESIDENT',
      activeSocietyId: w.sid,
      mfaVerified: false,
      amr: ['OTP'],
      supportGrantId: null,
      idleTimeoutMinutes: 60,
      absoluteExpiresAt: new Date(nowMs() + 86_400_000),
    },
  } as Ctx;
}

export async function setGov(w: GovWorld, values: Record<string, unknown>): Promise<void> {
  await sequelize.transaction(async (t: Transaction) => {
    for (const [k, v] of Object.entries(values))
      await settings.set({ ...w.admin, user: undefined }, w.sid, `governance.${k}` as never, v as never, t);
  });
}

export const counters = async (pollId: number): Promise<number[]> =>
  (await PollOption.findAll({ where: { pollId }, order: [['seq', 'ASC']] })).map(o => Number(o.voteCount));
export const pollRow = async (id: number) => (await Poll.findByPk(id))!;
export const rollOf = async (pollId: number) =>
  PollVote.findAll({ where: { pollId }, order: [['id', 'ASC']] });
export const auditsOf = async (action: string, entityId?: number) =>
  AuditLog.findAll({ where: { action, ...(entityId ? { entityId: String(entityId) } : {}) } as never });
export const triggersInstalled = async (): Promise<boolean> =>
  Number(
    (
      await sequelize.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('trg_pv_no_unvote','trg_po_counter_guard')",
        { type: QueryTypes.SELECT },
      )
    )[0]!.n,
  ) === 2;
