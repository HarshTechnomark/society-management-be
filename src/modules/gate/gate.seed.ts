import { Op } from 'sequelize';
import {
  AccessCard,
  BlacklistEntry,
  Delivery,
  GuardDevice,
  GuardShift,
  KeyRegisterEntry,
  LocationNode,
  PatrolCheckpoint,
  PatrolRound,
  PatrolScan,
  Role,
  SecurityIncident,
  Society,
  SocietyMember,
  Unit,
  User,
  Visitor,
  VisitorEntry,
  VisitorPass,
  sequelize,
} from '../../models';
import { addDays, addHours, addMinutes, now } from '../../lib/clock';
import { systemCtx, type Ctx } from '../../types/context';
import { joinMember } from '../access-control/access-control.members.service';
import { createNode } from '../society-setup/society-setup.locations.service';
import { settings } from '../society-setup/society-setup.public';
import {
  deliveryCodeHash,
  deviceTokenHash,
  encryptCode,
  hashPin,
  mobileHash,
  newQrNonce,
  newScanToken,
  passCodeHash,
  randomDigits,
} from './gate.crypto';
import { localDate } from './gate.rules';
import type { GuardPin, PatrolPlan } from './gate.types';

/**
 * Section 7.16 demo data for the demo society `sky-heights` (development only; idempotent: skipped when the society already has guard devices).
 * Gates "Main Gate" (module 08 seed) and "Gate 2" (added here), three ACTIVE devices (tokens printed by `npm run seed` in development), guards Pradeep
 * Singh, Mukesh Kumar and Ravi Thakur with PIN 2580 on every device, today's roster, 14 visitor entries (4 inside), 6 passes, 5 deliveries,
 * 8 checkpoints with a "Night round" plan and rounds for the last 7 days, 2 incidents, no open SOS, 2 blacklist entries, 6 access cards, 3 keys.
 */
export interface GateSeedReport {
  created: string[];
  skipped: string[];
  deviceTokens: Record<string, string>;
}

const GUARDS = [
  { name: 'Pradeep Singh', mobile: '9700000171' },
  { name: 'Mukesh Kumar', mobile: '9700000172' },
  { name: 'Ravi Thakur', mobile: '9700000173' },
];
const VISITORS: [string, string, 'GUEST' | 'DELIVERY' | 'CAB' | 'SERVICE' | 'OTHER', string][] = [
  ['Rahul Mehta', '9812345678', 'GUEST', 'Meeting'],
  ['Asha Patil', '9812345679', 'GUEST', 'Family visit'],
  ['Swiggy - Imran', '9812345680', 'DELIVERY', 'Food delivery'],
  ['Uber - Karan', '9812345681', 'CAB', 'Pickup'],
  ['Plumber Ramesh', '9812345682', 'SERVICE', 'Kitchen tap'],
  ['Neha Joshi', '9812345683', 'GUEST', 'Birthday'],
  ['Amazon - Sunil', '9812345684', 'DELIVERY', 'Parcel'],
  ['Electrician Vinod', '9812345685', 'SERVICE', 'AC repair'],
  ['Ola - Deepak', '9812345686', 'CAB', 'Drop'],
  ['Priya Nair', '9812345687', 'GUEST', 'Study group'],
  ['Zomato - Ajay', '9812345688', 'DELIVERY', 'Dinner'],
  ['Courier Manoj', '9812345689', 'OTHER', 'Documents'],
  ['Kiran Rao', '9812345690', 'GUEST', 'Lunch'],
  ['Painter Suresh', '9812345691', 'SERVICE', 'Quote'],
];

export async function seedGateDemo(): Promise<GateSeedReport> {
  const report: GateSeedReport = { created: [], skipped: [], deviceTokens: {} };
  if (process.env.NODE_ENV === 'production') {
    report.skipped.push('production');
    return report;
  }
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) {
    report.skipped.push('sky-heights missing');
    return report;
  }
  const sid = society.id!;
  if (await GuardDevice.count({ where: { societyId: sid } })) {
    report.skipped.push('sky-heights already has gate data');
    return report;
  }
  const units = await Unit.findAll({
    where: { societyId: sid, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    limit: 12,
  });
  if (units.length < 6) {
    report.skipped.push('sky-heights has no units yet');
    return report;
  }
  const ctx: Ctx = {
    ...systemCtx('seed'),
    society: { id: sid, name: society.name, status: society.status, timezone: society.timezone, planKey: '' },
  };
  // ---- gates
  let gate1 = await LocationNode.findOne({
    where: { societyId: sid, areaType: 'GATE', status: 'ACTIVE' },
    order: [['id', 'ASC']],
  });
  if (!gate1)
    gate1 = await LocationNode.findByPk(
      (await createNode(ctx, sid, { parentId: null, nodeType: 'AREA', areaType: 'GATE', name: 'Main Gate' }))
        .id,
    );
  let gate2 = await LocationNode.findOne({
    where: { societyId: sid, areaType: 'GATE', status: 'ACTIVE', id: { [Op.ne]: gate1!.id } },
  });
  if (!gate2)
    gate2 = await LocationNode.findByPk(
      (await createNode(ctx, sid, { parentId: null, nodeType: 'AREA', areaType: 'GATE', name: 'Gate 2' })).id,
    );
  const gates = [gate1!, gate2!];
  const areas = await LocationNode.findAll({
    where: { societyId: sid, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    limit: 8,
  });

  // ---- guards (users with a gate membership, role `guard`)
  const guardRole = await Role.findOne({ where: { societyId: sid, key: 'guard' } });
  const guardIds: number[] = [];
  for (const g of GUARDS) {
    let u = await User.findOne({ where: { mobile: g.mobile } });
    if (!u)
      u = await User.create({
        mobile: g.mobile,
        mobileVerifiedAt: now(),
        name: g.name,
        status: 'ACTIVE',
      } as never);
    if (guardRole && !(await SocietyMember.findOne({ where: { societyId: sid, userId: u.id! } })))
      await sequelize.transaction(tx =>
        joinMember(ctx, { societyId: sid, userId: u!.id!, role: guardRole, locationLabel: 'Gate' }, tx),
      );
    guardIds.push(u.id!);
  }
  report.created.push(`${guardIds.length} guards`);

  await sequelize.transaction(async t => {
    const at = now();
    // ---- devices (ACTIVE, PIN 2580 for every guard)
    const pinHash = await hashPin('2580');
    const pins: GuardPin[] = guardIds.map(userId => ({
      userId,
      pinHash,
      setAt: at.toISOString(),
      failedCount: 0,
      lockedUntil: null,
    }));
    const devices: GuardDevice[] = [];
    for (const [i, name] of ['Main Gate tablet', 'Gate 2 tablet', 'Patrol phone'].entries()) {
      const token = `demo-gate-device-${sid}-${i + 1}`.padEnd(43, 'x');
      report.deviceTokens[name] = token;
      devices.push(
        await GuardDevice.create(
          {
            societyId: sid,
            name,
            deviceType: i === 2 ? 'PHONE' : 'TABLET',
            gateNodeId: i === 2 ? null : gates[i]!.id,
            status: 'ACTIVE',
            pairingCodeHash: null,
            pairingCodeExpiresAt: null,
            deviceTokenHash: deviceTokenHash(token),
            pairedAt: at,
            pairedFromIp: '127.0.0.1',
            userAgent: 'seed',
            appVersion: '1.0.0',
            lastSeenAt: at,
            lastIp: '127.0.0.1',
            offlineAlertedAt: null,
            guardPins: pins,
            revokedAt: null,
            revokedBy: null,
            revokeReason: null,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        ),
      );
    }
    // ---- roster: one guard on duty at the main gate, two scheduled
    await GuardShift.create(
      {
        societyId: sid,
        guardUserId: guardIds[0]!,
        gateNodeId: gates[0]!.id,
        plannedStart: addHours(at, -2),
        plannedEnd: addHours(at, 10),
        status: 'ON_DUTY',
        startedAt: addHours(at, -2),
        startDeviceId: devices[0]!.id,
        sessionId: null,
        endedAt: null,
        endReason: null,
        handoverNote: null,
        handoverChecklist: null,
        handoverSnapshot: null,
        handoverToUserId: null,
        handoverAcknowledgedAt: null,
        handoverAcknowledgedBy: null,
        cancelReason: null,
        createdBy: null,
        updatedBy: null,
      },
      { transaction: t },
    );
    for (const [i, g] of guardIds.slice(1).entries())
      await GuardShift.create(
        {
          societyId: sid,
          guardUserId: g,
          gateNodeId: gates[i % 2]!.id,
          plannedStart: addHours(at, 10 + i),
          plannedEnd: addHours(at, 22 + i),
          status: 'SCHEDULED',
          startedAt: null,
          startDeviceId: null,
          sessionId: null,
          endedAt: null,
          endReason: null,
          handoverNote: null,
          handoverChecklist: null,
          handoverSnapshot: null,
          handoverToUserId: null,
          handoverAcknowledgedAt: null,
          handoverAcknowledgedBy: null,
          cancelReason: null,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );

    // ---- visitors and 14 entries (4 inside)
    for (const [i, [name, mobile, type, purpose]] of VISITORS.entries()) {
      const v = await Visitor.create(
        {
          societyId: sid,
          mobile,
          mobileHash: mobileHash(sid, mobile),
          name,
          company: null,
          visitCount: 1,
          firstVisitAt: addHours(at, -i),
          lastVisitAt: addHours(at, -i),
          anonymisedAt: null,
          createdBy: guardIds[0]!,
          updatedBy: guardIds[0]!,
        },
        { transaction: t },
      );
      const status = i < 4 ? 'INSIDE' : i === 4 ? 'WAITING' : 'EXITED';
      const inAt = addMinutes(at, -30 - i * 25);
      await VisitorEntry.create(
        {
          societyId: sid,
          visitorId: v.id,
          destination: 'UNIT',
          unitId: units[i % units.length]!.id,
          groupKey: null,
          visitorType: type,
          purpose,
          guestCount: 1,
          vehicleNumber: type === 'CAB' ? `MH12AB${1000 + i}` : null,
          photoFileId: null,
          status,
          passId: null,
          decisionSource: status === 'WAITING' ? null : i % 2 ? 'APP' : 'PHONE_CALL',
          decidedByUserId: null,
          decidedByName: status === 'WAITING' ? null : 'Resident',
          decidedAt: status === 'WAITING' ? null : inAt,
          decisionNote: null,
          approvalRequestedAt: status === 'WAITING' ? at : inAt,
          approvalExpiresAt: status === 'WAITING' ? addMinutes(at, 2) : null,
          approvalRequestCount: 1,
          approverCount: 1,
          entryGateNodeId: gates[i % 2]!.id,
          exitGateNodeId: status === 'EXITED' ? gates[0]!.id : null,
          guardDeviceId: devices[i % 2]!.id,
          checkedInAt: status === 'WAITING' ? null : inAt,
          checkedInBy: status === 'WAITING' ? null : guardIds[0]!,
          checkedOutAt: status === 'EXITED' ? addMinutes(inAt, 20) : null,
          checkedOutBy: status === 'EXITED' ? guardIds[0]! : null,
          expectedMinutes: null,
          isOvernight: false,
          overstayAlertedAt: null,
          blacklistEntryId: null,
          clientEventId: null,
          deviceRecordedAt: null,
          offlineCaptured: false,
          syncConflict: null,
          createdBy: guardIds[0]!,
          updatedBy: guardIds[0]!,
        },
        { transaction: t },
      );
    }
    report.created.push('14 visitor entries');

    // ---- 6 passes (codes are random; hosts are the first admin-less: use the society creator when no resident user exists)
    const host = (await SocietyMember.findOne({
      where: { societyId: sid, status: 'ACTIVE' },
      order: [['id', 'ASC']],
      transaction: t,
    }))!;
    for (let i = 0; i < 6; i++) {
      const code = randomDigits(6);
      const recurring = i >= 4;
      await VisitorPass.create(
        {
          societyId: sid,
          passType: recurring ? 'RECURRING' : 'ONE_TIME',
          hostType: 'UNIT',
          unitId: units[i]!.id,
          hostUserId: host.userId,
          visitorType: recurring ? 'SERVICE' : 'GUEST',
          visitorName: recurring ? `Tutor ${i}` : `Guest ${i + 1}`,
          visitorMobile: `98765400${10 + i}`,
          visitorId: null,
          purpose: recurring ? 'Tuition' : 'Visit',
          guestCount: 1 + (i % 3),
          validFrom: recurring ? null : addHours(at, i),
          validUntil: recurring ? null : addHours(at, i + 5),
          maxEntries: recurring ? null : 1,
          startDate: recurring ? localDate(at) : null,
          endDate: recurring ? localDate(addDays(at, 90)) : null,
          daysOfWeek: recurring ? 21 : null,
          windowStart: recurring ? '17:00:00' : null,
          windowEnd: recurring ? '19:00:00' : null,
          lastUsedAt: null,
          lastUsedDate: null,
          codeHash: passCodeHash(sid, code),
          codeEnc: encryptCode(code),
          qrNonce: newQrNonce(),
          noteForGuard: null,
          cancelledAt: null,
          cancelledBy: null,
          cancelReason: null,
          createdBy: host.userId,
          updatedBy: host.userId,
        },
        { transaction: t },
      );
    }
    report.created.push('6 passes');

    // ---- 5 deliveries at the gate
    for (const [i, courier] of ['Amazon', 'Flipkart', 'Swiggy Instamart', 'BlueDart', 'Myntra'].entries()) {
      const code = randomDigits(4);
      const d = await Delivery.create(
        {
          societyId: sid,
          unitId: units[i + 1]!.id,
          courierName: courier,
          recipientName: null,
          packageCount: 1,
          shelfLabel: `R1-S${i + 1}`,
          isPerishable: i === 2,
          photoFileId: null,
          collectCodeHash: '0'.repeat(64),
          collectCodeEnc: encryptCode(code),
          receivedAt: addHours(at, -i * 5),
          receivedGateNodeId: gates[0]!.id,
          receivedByUserId: guardIds[0]!,
          guardDeviceId: devices[0]!.id,
          handoverAllowedUntil: null,
          handoverAllowedBy: null,
          collectedAt: null,
          collectedByName: null,
          collectedByUserId: null,
          collectMethod: null,
          handedOverByUserId: null,
          overrideReason: null,
          returnedAt: null,
          returnReason: null,
          lastReminderAt: null,
          agedAlertedAt: null,
          clientEventId: null,
          deviceRecordedAt: null,
          createdBy: guardIds[0]!,
          updatedBy: guardIds[0]!,
        },
        { transaction: t },
      );
      d.collectCodeHash = deliveryCodeHash(sid, d.id, code);
      await d.save({ transaction: t });
    }
    report.created.push('5 deliveries');

    // ---- 8 checkpoints, the Night round plan and 7 days of rounds
    const cps: PatrolCheckpoint[] = [];
    for (let i = 0; i < 8; i++)
      cps.push(
        await PatrolCheckpoint.create(
          {
            societyId: sid,
            locationNodeId: areas[i % areas.length]!.id,
            name: `Checkpoint ${i + 1}`,
            scanToken: newScanToken(),
            nfcUid: null,
            latitude: null,
            longitude: null,
            instructions: null,
            sortOrder: i,
            archivedAt: null,
            tokenRotatedAt: null,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        ),
      );
    const plan: PatrolPlan = {
      key: 'night-round',
      name: 'Night round',
      startTimes: ['22:00', '00:00', '02:00', '04:00'],
      windowMinutes: 45,
      checkpointIds: cps.map(c => c.id),
      ordered: false,
      active: true,
    };
    await settings.set(ctx, sid, 'visitors.patrolPlans' as never, [plan] as never, t);
    for (let d = 1; d <= 7; d++) {
      const start = addDays(at, -d);
      const valid = d === 3 ? 7 : 8;
      const r = await PatrolRound.create(
        {
          societyId: sid,
          planKey: plan.key,
          planName: plan.name,
          scheduledStart: start,
          windowEnd: addMinutes(start, 45),
          ordered: false,
          checkpointIds: plan.checkpointIds,
          expectedCount: 8,
          scannedCount: valid,
          validScanCount: valid,
          status: valid === 8 ? 'COMPLETED' : 'PARTIAL',
          startedAt: start,
          startedByUserId: guardIds[d % 3]!,
          completedAt: valid === 8 ? addMinutes(start, 40) : null,
          closedAt: valid === 8 ? null : addMinutes(start, 45),
          missedCheckpointIds: valid === 8 ? null : [cps[7]!.id],
          missedAlertSentAt: null,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      for (let c = 0; c < valid; c++)
        await PatrolScan.create(
          {
            societyId: sid,
            roundId: r.id,
            checkpointId: cps[c]!.id,
            guardUserId: guardIds[d % 3]!,
            guardDeviceId: devices[2]!.id,
            method: 'QR',
            scannedAt: addMinutes(start, 4 * c + 1),
            receivedAt: addMinutes(start, 4 * c + 1),
            latitude: null,
            longitude: null,
            accuracyMeters: null,
            distanceMeters: null,
            isValid: true,
            invalidReason: null,
            note: null,
            photoFileId: null,
            incidentId: null,
            clientEventId: null,
          },
          { transaction: t },
        );
    }
    report.created.push('8 checkpoints, Night round, 7 rounds');

    // ---- 2 incidents, 2 blacklist entries, 6 access cards, 3 keys
    for (const [i, title] of ['Bicycle missing from B2 parking', 'Stray dog inside Tower A lobby'].entries())
      await SecurityIncident.create(
        {
          societyId: sid,
          title,
          category: i === 0 ? 'THEFT' : 'SAFETY_HAZARD',
          severity: i === 0 ? 'HIGH' : 'LOW',
          description: `${title}. Reported by the night guard.`,
          occurredAt: addDays(at, -i - 1),
          locationNodeId: areas[0]!.id,
          locationText: null,
          involvedUnitIds: [],
          source: 'GUARD',
          sosAlertId: null,
          status: i === 0 ? 'UNDER_REVIEW' : 'OPEN',
          reportedByUserId: guardIds[0]!,
          assignedToUserId: null,
          actionNote: null,
          closedAt: null,
          closedBy: null,
          closureNote: null,
          helpdeskTicketId: null,
          clientEventId: null,
          deviceRecordedAt: null,
          createdBy: guardIds[0]!,
          updatedBy: guardIds[0]!,
        },
        { transaction: t },
      );
    await BlacklistEntry.create(
      {
        societyId: sid,
        personName: 'Unknown salesman',
        mobileHash: mobileHash(sid, '9876500021'),
        mobileLast4: '0021',
        mobileEnc: encryptCode('9876500021'),
        vehicleNumber: null,
        action: 'BLOCK',
        reason: 'Theft attempt in 2025',
        photoFileId: null,
        subjectId: null,
        expiresAt: null,
        removedAt: null,
        removedBy: null,
        removeReason: null,
        lastHitAt: null,
        createdBy: null,
        updatedBy: null,
      },
      { transaction: t },
    );
    await BlacklistEntry.create(
      {
        societyId: sid,
        personName: null,
        mobileHash: null,
        mobileLast4: null,
        vehicleNumber: 'MH14ZZ9999',
        action: 'WATCH',
        reason: 'Parks in the fire lane',
        photoFileId: null,
        subjectId: null,
        expiresAt: null,
        removedAt: null,
        removedBy: null,
        removeReason: null,
        lastHitAt: null,
        createdBy: null,
        updatedBy: null,
      },
      { transaction: t },
    );
    for (let i = 0; i < 6; i++)
      await AccessCard.create(
        {
          societyId: sid,
          cardNumber: `GYM-${String(140 + i).padStart(4, '0')}`,
          rfidUid: null,
          holderType: 'RESIDENT',
          holderName: `Resident ${i + 1}`,
          holderUserId: null,
          unitId: units[i]!.id,
          status: 'ISSUED',
          validUntil: null,
          depositId: null,
          replacementInvoiceId: null,
          replacesCardId: null,
          issuedAt: addDays(at, -30),
          issuedBy: null,
          returnedAt: null,
          returnedTo: null,
          lostReportedAt: null,
          lostNote: null,
          blockedAt: null,
          blockReason: null,
          cancelledAt: null,
          cancelReason: null,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
    for (const [i, [label, tag]] of [
      ['Terrace door, Tower A', 'T-11'],
      ['Pump room', 'P-02'],
      ['Clubhouse store', 'C-07'],
    ].entries())
      await KeyRegisterEntry.create(
        {
          societyId: sid,
          keyLabel: label!,
          keyTag: tag!,
          locationNodeId: null,
          issuedToType: 'VENDOR',
          issuedToName: `Vendor ${i + 1}`,
          issuedToMobile: `97000002${10 + i}`,
          issuedToUserId: null,
          unitId: null,
          purpose: 'Maintenance work',
          issuedAt: addHours(at, -3 - i),
          issuedByUserId: guardIds[0]!,
          issuedGateNodeId: gates[0]!.id,
          dueBackAt: addHours(at, i === 2 ? -1 : 3),
          returnedAt: null,
          receivedByUserId: null,
          returnNote: null,
          lostAt: null,
          lostNote: null,
          overdueAlertedAt: null,
          depositId: null,
          clientEventId: null,
          deviceRecordedAt: null,
          createdBy: guardIds[0]!,
          updatedBy: guardIds[0]!,
        },
        { transaction: t },
      );
    report.created.push('2 incidents, 2 blacklist entries, 6 access cards, 3 keys');
  });
  return report;
}
