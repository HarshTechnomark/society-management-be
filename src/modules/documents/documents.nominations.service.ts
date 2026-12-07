import type { z } from 'zod';
import { MemberRegisterEntry, Nomination } from '../../models';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { AUDIT, ENTITY, ERR, FILE_PURPOSE } from './documents.constants';
import { documentsPorts } from './documents.ports';
import {
  canSeeContacts,
  entryNotFound,
  nominationSetsOf,
  settleNominations,
} from './documents.registers.core';
import {
  auditDoc,
  docTx,
  invalidState,
  lockRow,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './documents.shared';
import type * as s from './documents.registers.validation';
import type { NominationSetView } from './documents.types';

/**
 * Part 23.3 nominations service (BR-23-43..45). Nominee rows carry no `version`: every change locks the member entry first. Audit rows hold
 * ids, counts and set numbers only (no nominee names, mobiles or addresses, 9.3).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);

/** Age in whole years on `on` (both `YYYY-MM-DD`). */
export function ageOn(dob: string, on: string): number {
  let age = Number(on.slice(0, 4)) - Number(dob.slice(0, 4));
  if (on.slice(5) < dob.slice(5)) age -= 1;
  return age;
}
const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();

/** `GET /registers/members/:id/nominations` */
export async function listNominations(ctx: Ctx, id: number): Promise<NominationSetView[]> {
  const e = await MemberRegisterEntry.findOne({
    where: { id, societyId: societyIdOf(ctx) },
    attributes: ['id'],
  });
  if (!e) throw entryNotFound();
  return nominationSetsOf(id, canSeeContacts(ctx));
}

/** `POST /registers/members/:id/nominations` (Idem): a new set; the previous ACTIVE set becomes SUPERSEDED. */
export async function recordNomination(
  ctx: Ctx,
  id: number,
  input: I<typeof s.nominationCreate>,
): Promise<NominationSetView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  if (input.nominationDate > today)
    throw bad('nominationDate', 'The nomination date cannot be in the future');
  input.nominees.forEach((n, i) => {
    if (n.nomineeDateOfBirth && n.nomineeDateOfBirth > today)
      throw bad(`nominees.${i}.nomineeDateOfBirth`, 'The date of birth cannot be in the future');
  });
  const total = input.nominees.reduce((a, n) => a + Math.round(n.sharePercent * 100), 0);
  if (total !== 10_000)
    throw unprocessable(
      ERR.nominationTotalInvalid,
      'The nominee shares must add up to exactly 100.00 percent',
      'nominees',
    );
  const setNo = await docTx(async t => {
    const e = await lockRow(MemberRegisterEntry, societyId, id, t, entryNotFound);
    if (e.status !== 'ACTIVE' || e.memberClass === 'NOMINAL')
      throw invalidState('Nominations are recorded only for an active ordinary or joint member');
    input.nominees.forEach((n, i) => {
      if (norm(n.nomineeName) === norm(e.memberName))
        throw unprocessable(
          ERR.nomineeIsMember,
          'A member cannot nominate themselves',
          `nominees.${i}.nomineeName`,
        );
      if (n.nomineeDateOfBirth && ageOn(n.nomineeDateOfBirth, input.nominationDate) < 18 && !n.guardianName)
        throw unprocessable(
          ERR.guardianRequired,
          'A nominee under 18 needs a guardian',
          `nominees.${i}.guardianName`,
        );
    });
    const max = Number(
      (await Nomination.max('setNo', { where: { memberEntryId: e.id }, transaction: t })) ?? 0,
    );
    const next = max + 1;
    await Nomination.update(
      { status: 'SUPERSEDED', updatedBy: userIdOf(ctx) },
      { where: { memberEntryId: e.id, status: 'ACTIVE' }, transaction: t },
    );
    const rows: Nomination[] = [];
    for (const [i, n] of input.nominees.entries())
      rows.push(
        await Nomination.create(
          {
            societyId,
            memberEntryId: e.id,
            unitId: e.unitId,
            setNo: next,
            seqNo: i + 1,
            nomineeName: n.nomineeName,
            relationship: n.relationship,
            nomineeDateOfBirth: n.nomineeDateOfBirth ?? null,
            nomineeAddress: n.nomineeAddress,
            nomineeMobile: n.nomineeMobile ?? null,
            sharePercent: n.sharePercent.toFixed(4),
            guardianName: n.guardianName ?? null,
            nominationDate: input.nominationDate,
            witnessName: input.witnessName ?? null,
            formFileId: input.formFileId ?? null,
            status: 'ACTIVE',
            createdBy: userIdOf(ctx),
            updatedBy: userIdOf(ctx),
          } as never,
          { transaction: t },
        ),
      );
    if (input.formFileId)
      await documentsPorts().files.link(
        ctx,
        [input.formFileId],
        FILE_PURPOSE.document,
        'nomination',
        Number(rows[0]!.id),
        t,
        { field: 'formFileId', uploadedBy: userIdOf(ctx) },
      );
    await auditDoc(ctx, t, {
      action: AUDIT.nominationRecorded,
      entityType: ENTITY.nomination,
      entityId: rows[0]!.id,
      after: {
        memberEntryId: Number(e.id),
        setNo: next,
        nominees: rows.length,
        nominationDate: input.nominationDate,
        superseded: max ? max : null,
        formFileId: input.formFileId ?? null,
      },
    });
    return next;
  });
  return (await nominationSetsOf(id, canSeeContacts(ctx))).find(x => x.setNo === setNo)!;
}

/** `POST /registers/members/:id/nominations/revoke`: the ACTIVE set becomes REVOKED with the reason. */
export async function revokeNomination(ctx: Ctx, id: number, reason: string): Promise<NominationSetView> {
  const societyId = societyIdOf(ctx);
  const setNo = await docTx(async t => {
    const e = await lockRow(MemberRegisterEntry, societyId, id, t, entryNotFound);
    const n = await settleNominations(ctx, e, 'REVOKE', todayOf(ctx), reason, t);
    if (n === null) throw invalidState('This member has no active nomination');
    return n;
  });
  return (await nominationSetsOf(id, canSeeContacts(ctx))).find(x => x.setNo === setNo)!;
}
