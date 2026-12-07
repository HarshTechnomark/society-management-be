import { Op } from 'sequelize';
import type { JobData } from '../../lib/queue';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { DocumentJob, MemberRegisterEntry, Nomination, ShareCertificate } from '../../models';
import { FILE_PURPOSE, JOBS, NOTIFY, type RegisterKind } from './documents.constants';
import { setJobSlot } from './documents.jobs';
import { documentsPorts } from './documents.ports';
import { unitLabels, ymdOf } from './documents.registers.core';
import { docTx, documentsSettings, notifyAfterCommit, todayOf, societyCtx } from './documents.shared';

/**
 * Part 23.3 job `documents:export-register` (BR-23-36, 9.1): claims the QUEUED row under lock (a second run does nothing), builds the
 * Form I / Form J style rows (no mobile numbers or e-mails, BR-23-45), stores an `EXPORT_FILE` for the requester (kept 7 days) and notifies
 * them after commit. Any failure marks the row FAILED with `errorCode` `EXPORT_FAILED`.
 */
const KEEP_FILE_DAYS = 7;
const rupees = (paise: number) => (paise / 100).toFixed(2);

export async function registerRows(
  societyId: number,
  register: RegisterKind,
  asOn: string,
): Promise<Record<string, unknown>[]> {
  if (register === 'MEMBERS') {
    const rows = await MemberRegisterEntry.findAll({
      where: {
        societyId,
        admissionDate: { [Op.lte]: asOn },
        [Op.or]: [{ ceasedOn: null }, { ceasedOn: { [Op.gt]: asOn } }],
      } as never,
      order: [['registerNo', 'ASC']],
    });
    const nominees = new Map<number, string[]>();
    for (const n of await Nomination.findAll({
      where: { memberEntryId: rows.map(r => Number(r.id)), status: ['ACTIVE', 'EFFECTED'] },
      order: [['seqNo', 'ASC']],
    }))
      nominees.set(n.memberEntryId, [...(nominees.get(n.memberEntryId) ?? []), n.nomineeName]);
    return rows.map(r => ({
      serialNo: r.registerNo,
      memberName: r.memberName,
      address: r.address,
      occupation: r.occupation ?? '',
      memberClass: r.memberClass,
      admissionDate: ymdOf(r.admissionDate),
      sharesHeld: r.sharesHeld,
      shareNumbers: r.shareNoFrom ? `${r.shareNoFrom}-${r.shareNoTo}` : '',
      amountPaidRupees: rupees(Number(r.amountPaidPaise)),
      nominees: (nominees.get(Number(r.id)) ?? []).join('; '),
      cessationDate: ymdOf(r.ceasedOn) ?? '',
      cessationReason: r.cessationReason ?? '',
      remarks: r.notes ?? '',
    }));
  }
  if (register === 'SHARES') {
    const rows = await ShareCertificate.findAll({
      where: { societyId, certificateNo: { [Op.ne]: null }, issueDate: { [Op.lte]: asOn } } as never,
      order: [
        ['shareNoFrom', 'ASC'],
        ['id', 'ASC'],
      ],
    });
    const labels = await unitLabels(rows.map(r => r.unitId));
    return rows.map(c => ({
      certificateNo: c.certificateNo,
      unit: labels.get(Number(c.unitId)) ?? '',
      holders: c.holderNames,
      sharesCount: c.sharesCount,
      shareNumbers: `${c.shareNoFrom}-${c.shareNoTo}`,
      faceValueRupees: rupees(Number(c.faceValuePaise)),
      totalValueRupees: rupees(Number(c.totalValuePaise)),
      paidUpRupees: rupees(Number(c.paidUpPaise)),
      issueDate: ymdOf(c.issueDate),
      certificateType: c.certificateType,
      status: c.status,
      endorsements: c.endorsementText ?? '',
    }));
  }
  const rows = await Nomination.findAll({
    where: { societyId, nominationDate: { [Op.lte]: asOn }, status: ['ACTIVE', 'EFFECTED'] },
    order: [
      ['memberEntryId', 'ASC'],
      ['setNo', 'ASC'],
      ['seqNo', 'ASC'],
    ],
  });
  const entries = new Map(
    (
      await MemberRegisterEntry.findAll({
        where: { id: [...new Set(rows.map(r => r.memberEntryId))] },
        attributes: ['id', 'registerNo', 'memberName'],
      })
    ).map(e => [Number(e.id), e]),
  );
  const labels = await unitLabels(rows.map(r => r.unitId));
  return rows.map(n => ({
    memberSerialNo: entries.get(n.memberEntryId)?.registerNo ?? '',
    memberName: entries.get(n.memberEntryId)?.memberName ?? '',
    unit: labels.get(Number(n.unitId)) ?? '',
    setNo: n.setNo,
    status: n.status,
    nominationDate: ymdOf(n.nominationDate),
    nomineeName: n.nomineeName,
    relationship: n.relationship,
    sharePercent: Number(n.sharePercent).toFixed(2),
    guardianName: n.guardianName ?? '',
  }));
}

export async function exportRegister(societyId: number, data: JobData): Promise<void> {
  const id = Number(data.exportId);
  if (!Number.isInteger(id) || id <= 0) return;
  const claimed = await docTx(async t => {
    const row = await DocumentJob.findOne({
      where: { id, societyId, kind: 'REGISTER_EXPORT' },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row || row.status !== 'QUEUED') return null;
    await row.update({ status: 'RUNNING', startedAt: now(), version: row.version + 1 } as never, {
      transaction: t,
    });
    return row;
  });
  if (!claimed) return;
  const p = claimed.params as {
    register: RegisterKind;
    format: 'CSV' | 'XLSX' | 'PDF';
    asOn?: string | null;
  };
  const ctx = await societyCtx(societyId, 'documents-export-register');
  try {
    const asOn = p.asOn ?? todayOf(ctx);
    const cfg = await documentsSettings(societyId);
    const label =
      p.register === 'MEMBERS'
        ? cfg.formLabelMembers
        : p.register === 'SHARES'
          ? cfg.formLabelShares
          : 'Nominations';
    const rows = await registerRows(societyId, p.register, asOn);
    const file = await documentsPorts().renderer.registerFile({
      societyId,
      exportId: id,
      format: p.format,
      rows,
      title: `${label} register as on ${asOn}`,
    });
    const stored = await documentsPorts().files.storeSystemFile({
      societyId,
      purpose: FILE_PURPOSE.exportFile,
      name: `register-${p.register.toLowerCase()}-${asOn}.${file.ext}`,
      content: file.content,
      contentType: file.contentType,
      ownerUserId: claimed.requestedBy ?? null,
    });
    await docTx(async t => {
      const row = await DocumentJob.findOne({ where: { id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!row || row.status !== 'RUNNING') return;
      await row.update(
        {
          status: 'READY',
          fileId: stored.fileId,
          documentCount: rows.length,
          completedAt: now(),
          expiresAt: addMinutes(now(), KEEP_FILE_DAYS * 24 * 60),
          version: row.version + 1,
        } as never,
        { transaction: t },
      );
      if (row.requestedBy)
        notifyAfterCommit(
          t,
          NOTIFY.registerExportReady,
          [{ userId: Number(row.requestedBy) }],
          { exportId: id, register: p.register, format: p.format, link: `/registers/exports/${id}` },
          { societyId },
        );
    });
  } catch (err) {
    logger.error({ err, exportId: id }, 'register export failed');
    await docTx(async t => {
      const row = await DocumentJob.findOne({ where: { id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!row || row.status !== 'RUNNING') return;
      await row.update(
        {
          status: 'FAILED',
          errorCode: 'EXPORT_FAILED',
          completedAt: now(),
          version: row.version + 1,
        } as never,
        { transaction: t },
      );
    });
  }
}

/** Idempotent. Called from `registerDocumentsJobs`. */
export function registerRegisterJobs(): void {
  setJobSlot(JOBS.exportRegister, exportRegister);
}
