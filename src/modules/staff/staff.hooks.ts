import { Op, type Transaction } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff } from '../../models';
import { AUDIT, ENTITY, NOTIFY, PERM, RT, roomAdmin, roomGate, roomUnit } from './staff.constants';
import { staffPorts } from './staff.ports';
import { normaliseMobile } from './staff.rules';
import {
  auditStaff,
  emitAfterCommit,
  inSavepoint,
  membersWith,
  notifyAfterCommit,
  snapshot,
  societyCtx,
  toRecipients,
  unitResidentUserIds,
} from './staff.shared';
import { helpMachine, staffMachine } from './staff.state';

/**
 * Registrations other modules call back into (8.26). The foundation wires them (module 17 `setGatePorts({ staff })`; module 21 will call
 * `staffHooks.onVendorBlocked`), so the wiring is fixed; part 20.1 owns the bodies.
 * Rules for the bodies: run inside the caller's transaction `t` (in a SAVEPOINT, so a failure undoes only this module's writes); lock rows before
 * changing them; idempotent (the state is re-checked under the lock); audit with a system ctx (`societyCtx`); side effects only after commit.
 */
const GATE_BLACKLIST_REASON = 'Blacklisted at the gate (module 17)';
const GATE_LIFT_REASON = 'Gate blacklist entry lifted (module 17)';

const changed = (t: Transaction, societyId: number, personType: 'STAFF' | 'HELP', personId: number) => {
  emitAfterCommit(t, roomGate(societyId), RT.changed, { personType, personId });
  emitAfterCommit(t, roomAdmin(societyId), RT.changed, { personType, personId });
};

export const staffHooks = {
  /**
   * BR-20-54 (20.1): module 17 added (`active: true`) or lifted a blacklist entry. Added: a non-exited staff or non-rejected help with that mobile
   * becomes BLACKLISTED with `blacklistEntryId`; lifted: a person with that `blacklistEntryId` becomes SUSPENDED. Residents of ACTIVE linked units
   * get `staff.help_blocked`. `mobile` may be null (an entry without a mobile matches nobody).
   */
  async onBlacklistChanged(
    t: Transaction,
    societyId: number,
    input: { mobile: string | null; entryId: number; active: boolean },
  ): Promise<void> {
    const ctx = await societyCtx(societyId, 'staff:blacklist-hook');
    await inSavepoint(t, async () => {
      if (input.active) {
        const mobile = normaliseMobile(input.mobile);
        if (!mobile) return;
        const staff = await SocietyStaff.findAll({
          where: { societyId, mobile, status: { [Op.ne]: 'EXITED' } },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        for (const s of staff) {
          if (s.status === 'BLACKLISTED') {
            if (!s.blacklistEntryId) await s.update({ blacklistEntryId: input.entryId }, { transaction: t });
            continue;
          }
          if (!staffMachine.can(s.status, 'BLACKLIST')) continue;
          const before = snapshot(s);
          await s.update(
            {
              status: 'BLACKLISTED',
              statusReason: GATE_BLACKLIST_REASON,
              blacklistEntryId: input.entryId,
              version: s.version + 1,
              updatedBy: null,
            },
            { transaction: t },
          );
          await auditStaff(ctx, t, {
            action: AUDIT.staffBlacklisted,
            entityType: ENTITY.staff,
            entityId: s.id,
            entityLabel: s.name,
            before,
            after: snapshot(s),
            reason: GATE_BLACKLIST_REASON,
          });
          changed(t, societyId, 'STAFF', s.id);
        }
        const helps = await DomesticHelp.findAll({
          where: { societyId, mobile, status: { [Op.ne]: 'REJECTED' } },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        for (const h of helps) {
          if (h.status === 'BLACKLISTED') {
            if (!h.blacklistEntryId) await h.update({ blacklistEntryId: input.entryId }, { transaction: t });
            continue;
          }
          if (!helpMachine.can(h.status, 'BLACKLIST')) continue;
          const before = snapshot(h);
          await h.update(
            {
              status: 'BLACKLISTED',
              statusReason: GATE_BLACKLIST_REASON,
              blacklistEntryId: input.entryId,
              version: h.version + 1,
              updatedBy: null,
            },
            { transaction: t },
          );
          await auditStaff(ctx, t, {
            action: AUDIT.helpBlacklisted,
            entityType: ENTITY.help,
            entityId: h.id,
            entityLabel: h.name,
            before,
            after: snapshot(h),
            reason: GATE_BLACKLIST_REASON,
          });
          const links = await DomesticHelpUnit.findAll({
            where: { societyId, domesticHelpId: h.id, status: 'ACTIVE' },
            attributes: ['id', 'unitId'],
            transaction: t,
          });
          const users: number[] = [];
          for (const l of links) {
            users.push(...(await unitResidentUserIds(societyId, l.unitId)));
            emitAfterCommit(t, roomUnit(l.unitId), RT.helpChanged, { linkId: l.id });
          }
          notifyAfterCommit(t, NOTIFY.helpBlocked, toRecipients(users), { helpName: h.name }, { societyId });
          changed(t, societyId, 'HELP', h.id);
        }
        return;
      }
      // lifted: whoever carries this entry becomes SUSPENDED (an admin then reactivates)
      const staff = await SocietyStaff.findAll({
        where: { societyId, blacklistEntryId: input.entryId, status: 'BLACKLISTED' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      for (const s of staff) {
        const before = snapshot(s);
        await s.update(
          {
            status: staffMachine.assert(s.status, 'UNBLACKLIST'),
            statusReason: GATE_LIFT_REASON,
            blacklistEntryId: null,
            version: s.version + 1,
            updatedBy: null,
          },
          { transaction: t },
        );
        await auditStaff(ctx, t, {
          action: AUDIT.staffUnblacklisted,
          entityType: ENTITY.staff,
          entityId: s.id,
          entityLabel: s.name,
          before,
          after: snapshot(s),
          reason: GATE_LIFT_REASON,
        });
        changed(t, societyId, 'STAFF', s.id);
      }
      const helps = await DomesticHelp.findAll({
        where: { societyId, blacklistEntryId: input.entryId, status: 'BLACKLISTED' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      for (const h of helps) {
        const before = snapshot(h);
        await h.update(
          {
            status: helpMachine.assert(h.status, 'UNBLACKLIST'),
            statusReason: GATE_LIFT_REASON,
            blacklistEntryId: null,
            version: h.version + 1,
            updatedBy: null,
          },
          { transaction: t },
        );
        await auditStaff(ctx, t, {
          action: AUDIT.helpUnblacklisted,
          entityType: ENTITY.help,
          entityId: h.id,
          entityLabel: h.name,
          before,
          after: snapshot(h),
          reason: GATE_LIFT_REASON,
        });
        changed(t, societyId, 'HELP', h.id);
      }
    });
  },
  /**
   * BR-20-6 (20.1): every ACTIVE staff row of the vendor → SUSPENDED (`VENDOR_BLOCKED`); future shifts stay (the supervisor reassigns);
   * `staff.agency_staff_suspended` to members with `staff.society_staff.edit` after commit.
   */
  async onVendorBlocked(t: Transaction, societyId: number, vendorId: number): Promise<void> {
    const ctx = await societyCtx(societyId, 'staff:vendor-hook');
    await inSavepoint(t, async () => {
      const rows = await SocietyStaff.findAll({
        where: { societyId, vendorId, status: 'ACTIVE' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!rows.length) return;
      for (const s of rows) {
        const before = snapshot(s);
        await s.update(
          {
            status: staffMachine.assert(s.status, 'SUSPEND'),
            statusReason: 'VENDOR_BLOCKED',
            version: s.version + 1,
            updatedBy: null,
          },
          { transaction: t },
        );
        await auditStaff(ctx, t, {
          action: AUDIT.staffSuspended,
          entityType: ENTITY.staff,
          entityId: s.id,
          entityLabel: s.name,
          before,
          after: snapshot(s),
          reason: 'VENDOR_BLOCKED',
        });
        changed(t, societyId, 'STAFF', s.id);
      }
      const vendor = await staffPorts().vendors.get(societyId, vendorId);
      notifyAfterCommit(
        t,
        NOTIFY.agencyStaffSuspended,
        toRecipients(await membersWith(societyId, PERM.staffEdit)),
        { vendorName: vendor?.name || 'The agency', count: rows.length },
        { societyId },
      );
    });
  },
};
