import type { Transaction } from 'sequelize';
import { Op } from 'sequelize';
import { MeetingAttendee, Poll, Resolution } from '../../models';
import { setAccessPorts } from '../access-control/access-control.public';
import { setCommunicationPorts } from '../communication/communication.public';
import { assertGovernancePortsReady } from './governance.ports';
import { linkEntity } from './governance.resolutions.service';
import { governanceReportsImpl } from './governance.reports';
import { registerGovernanceTemplates } from './governance.notify.templates';
import { registerGovernanceExports } from './governance.exports';
import { registerGovernancePurge } from './governance.purge';
import { registerGovernanceLifecycle } from './governance.lifecycle';
import { registerGovernanceJobs } from './governance.jobs';
import { registerIntegrityJobs } from './governance.integrity.service';
import type { ResolutionRef } from './governance.types';

/**
 * Public API of module 22 (8.30). Other modules import ONLY this file.
 *
 * - `resolutions.verifyRef` (real): modules 11, 13, 21 check a sanction reference.
 * - `resolutions.linkEntity` (part 22.2): owner modules attach their record to a PASSED resolution.
 * - `polls.getOpenStatus` (real): module 16 `VOTE` action (BR-22-54); also wired as module 16 `targets.isOpen('VOTE')`.
 * - `governanceReports.meetings|polls` (part 22.5): module 24.
 * - `governanceHooks.onMemberEnded` (part 22.1 fills the body; foundation: removes the user from custom invitee lists of future DRAFT /
 *   PUBLISHED meetings), `onUserAnonymised` (no-op: statutory snapshots keep names, the user row is anonymised by module 02).
 */
export const resolutions = {
  async verifyRef(societyId: number, resolutionNo: string): Promise<ResolutionRef | null> {
    const r = await Resolution.findOne({ where: { societyId, resolutionNo } });
    if (!r) return null;
    return {
      id: Number(r.id),
      resolutionNo: r.resolutionNo,
      status: r.status,
      text: r.text,
      amountPaise: r.amountPaise === null || r.amountPaise === undefined ? null : Number(r.amountPaise),
      decidedAt: new Date(r.decidedAt).toISOString(),
    };
  },
  linkEntity,
};

export const polls = {
  async getOpenStatus(
    societyId: number,
    pollId: number,
  ): Promise<{ id: number; title: string; status: string; closesAt: string | null } | null> {
    const p = await Poll.findOne({ where: { id: pollId, societyId } });
    if (!p) return null;
    return {
      id: Number(p.id),
      title: p.title,
      status: p.status,
      closesAt: p.closesAt ? new Date(p.closesAt).toISOString() : null,
    };
  },
};

export const governanceReports = governanceReportsImpl;

export const governanceHooks = {
  async onMemberEnded(societyId: number, userId: number, t: Transaction): Promise<void> {
    await MeetingAttendee.destroy({
      where: {
        societyId,
        userId,
        capacity: 'INVITEE',
        meetingId: {
          [Op.in]: MeetingAttendee.sequelize!.literal(
            `(SELECT id FROM meetings WHERE societyId = ${Number(societyId)} AND status IN ('DRAFT','PUBLISHED') AND deletedAt IS NULL)`,
          ) as never,
        },
      },
      transaction: t,
    });
  },
  async onUserAnonymised(_userId: number, _t: Transaction): Promise<void> {
    // BR 13.4: names in statutory snapshots stay; nothing to change here.
  },
};

/**
 * Start-up hook (call after `registerSocieties()`, `registerCommittee()` and `registerCommunication()`; done in `server.ts`, `worker.ts` and
 * `npm run seed`). Idempotent: templates, export provider, purge handler, `MINUTES` approval type, module 16 `VOTE` target, jobs.
 */
export function registerGovernance(): void {
  assertGovernancePortsReady();
  registerGovernanceTemplates();
  registerGovernanceExports();
  registerGovernancePurge();
  registerGovernanceLifecycle();
  registerGovernanceJobs();
  registerIntegrityJobs(); // 22.5: governance-integrity-check
  // 22.5: module 03 calls the member-ended hook in the transaction that ends a membership (8.30)
  setAccessPorts({
    governance: {
      onMemberEnded: (societyId, userId, t) => governanceHooks.onMemberEnded(societyId, userId, t),
    },
  });
  setCommunicationPorts({
    targets: {
      isOpen: async (kind, societyId, refId) =>
        kind === 'VOTE' ? (await polls.getOpenStatus(societyId, refId))?.status === 'OPEN' : false,
    },
  });
}
