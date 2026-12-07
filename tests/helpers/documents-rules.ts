import { InboxItem, RuleViolation, SocietyRule, sequelize } from '../../src/models';
import { drainQueues } from '../../src/lib/queue';
import { settings } from '../../src/modules/society-setup/society-setup.public';
import { systemCtx } from '../../src/types/context';
import { idem } from './access';
import { makeFile, makeRule, type DocWorld, type Member } from './documents';

/** Part 23.4 test helpers (rule book and violations): rules, violations over HTTP, settings, inbox, after-commit settling. */

export const sysCtx = (societyId: number) => ({
  ...systemCtx('test'),
  society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
});

/** A published, fineable NOISE-like rule (default ₹500, max ₹2,000) with optional escalation and first-offence warning. */
export async function fineRule(
  w: DocWorld,
  o: Partial<{
    ruleKey: string;
    escalation: { offenceNo: number; multiplierPercent: number }[];
    firstOffenceWarning: boolean;
    defaultFinePaise: number;
    maxFinePaise: number;
    isFineable: boolean;
  }> = {},
): Promise<SocietyRule> {
  const rule = await makeRule(w.sid, {
    ruleKey: o.ruleKey ?? 'QUIET',
    isFineable: o.isFineable ?? true,
    defaultFinePaise: o.defaultFinePaise ?? 50_000,
    maxFinePaise: o.maxFinePaise ?? 200_000,
  });
  await rule.update({
    escalation: o.escalation ?? [],
    firstOffenceWarning: o.firstOffenceWarning ?? false,
  } as never);
  return rule;
}

/** `POST /rule-violations` by `who` (default the secretary); returns the body data. */
export async function report(
  w: DocWorld,
  ruleKey: string,
  o: Partial<{
    unitId: number;
    by: Member;
    evidence: number;
    offenderResidentId: number;
    occurredOn: string;
  }> = {},
) {
  const by = o.by ?? w.secretary;
  const evidenceFileIds = Array.from({ length: o.evidence ?? 0 }, (_, i) =>
    makeFile(w.sid, { purpose: 'RULE_EVIDENCE', name: `evidence-${i + 1}.jpg`, contentType: 'image/jpeg' }),
  );
  const r = await by.c(
    'post',
    '/rule-violations',
    {
      unitId: o.unitId ?? w.owners[0]!.unitId,
      ruleKey,
      occurredOn: o.occurredOn ?? '2026-12-06',
      description: 'Loud music after 11 pm on Saturday night',
      location: 'Balcony',
      ...(o.offenderResidentId ? { offenderResidentId: o.offenderResidentId } : {}),
      ...(evidenceFileIds.length ? { evidenceFileIds } : {}),
    },
    { headers: idem() },
  );
  if (r.status !== 201) throw new Error(`report failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}

/** `POST …/notice` by the secretary. */
export async function notice(w: DocWorld, id: number, responseDueOn?: string) {
  const r = await w.secretary.c('post', `/rule-violations/${id}/notice`, {
    message: 'Please explain the noise complaint received about your flat.',
    ...(responseDueOn ? { responseDueOn } : {}),
  });
  if (r.status !== 200) throw new Error(`notice failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}

/** Moves a NOTICE_SENT violation past its reply date by shifting the DB date (the clock stays: access tokens last 15 minutes). */
export async function noticeLapsed(id: number): Promise<void> {
  await RuleViolation.update({ responseDueOn: '2026-12-06' } as never, { where: { id } });
}

export const version = async (id: number): Promise<number> =>
  Number((await RuleViolation.findByPk(id))!.version);

/** `POST …/decision` by `who` (default the chairman) at the current version. */
export async function decideV(
  w: DocWorld,
  id: number,
  body: Record<string, unknown>,
  who: { c: DocWorld['c'] } = w,
) {
  return who.c(
    'post',
    `/rule-violations/${id}/decision`,
    { version: await version(id), ...body },
    { headers: idem() },
  );
}

export const setRuleSetting = (societyId: number, key: string, value: unknown) =>
  sequelize.transaction(t =>
    settings.set(sysCtx(societyId) as never, societyId, key as never, value as never, t),
  );

/** Inbox rows of a template for a user (notify runs after commit: waits up to 3 s). */
export async function inboxOf(userId: number, templateKey: string, min = 1): Promise<InboxItem[]> {
  for (let i = 0; i < 60; i++) {
    const rows = await InboxItem.findAll({ where: { userId, templateKey } });
    if (rows.length >= min) return rows;
    await new Promise(r => setTimeout(r, 50));
  }
  return InboxItem.findAll({ where: { userId, templateKey } });
}
/** Settles after-commit work (notifications, jobs). */
export async function settle(): Promise<void> {
  await drainQueues();
  await new Promise(r => setTimeout(r, 150));
}
