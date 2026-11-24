import { Op, type Transaction } from 'sequelize';
import { SecurityIncident, Unit } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  PERM,
  RT,
  INCIDENT_CATEGORY_LABEL,
  INCIDENT_SEVERITY_LABEL,
  roomAdmin,
  type IncidentSource,
  type Severity,
} from './gate.constants';
import { gatePorts } from './gate.ports';
import { assertOccurredAt, deviceTime } from './gate.rules';
import {
  assertLocationNode,
  emitAfterCommit,
  notifyAfterCommit,
  replayOf,
  societyIdOf,
  touchReports,
} from './gate.shared';
import type { IncidentCreateInput } from './gate.types';

/**
 * 8.9 create (gate `source = GUARD`, admin `ADMIN`, SOS resolve `SOS`, patrol scan `PATROL`). Validates the place (one of node or text), involved units,
 * `occurredAt`, evidence files (`SECURITY_EVIDENCE`, 0–5). HIGH and CRITICAL notify `gate.incident_reported` to `security.incidents.edit` holders
 * (BR-17-51); realtime `gate.incident.created`. Replays of a `clientEventId` return the stored row. The PATCH (6.8) is part 17.4.
 */
export async function createIncident(
  ctx: Ctx,
  input: IncidentCreateInput,
  opts: { source: IncidentSource; sosAlertId?: number | null },
  t: Transaction,
): Promise<{ incident: SecurityIncident; duplicate: boolean }> {
  const societyId = societyIdOf(ctx);
  const replay = await replayOf(
    SecurityIncident,
    societyId,
    input.clientEventId,
    { title: input.title, category: input.category },
    t,
  );
  if (replay) return { incident: replay, duplicate: true };
  const at = now();
  const occurredAt = new Date(input.occurredAt);
  if (opts.source === 'GUARD' || opts.source === 'ADMIN') assertOccurredAt(occurredAt, at);
  if (input.deviceRecordedAt) deviceTime(new Date(input.deviceRecordedAt), at);
  if (!input.locationNodeId && !input.locationText)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Say where it happened', [
      { field: 'locationText', message: 'A place or a description is required' },
    ]);
  if (input.locationNodeId) await assertLocationNode(societyId, input.locationNodeId, t);
  const involved = [...new Set(input.involvedUnitIds ?? [])];
  if (involved.length > 10)
    throw new UnprocessableError(ERR.businessRuleFailed, 'At most 10 units', [
      { field: 'involvedUnitIds', message: '0 to 10' },
    ]);
  if (
    involved.length &&
    (await Unit.count({ where: { societyId, id: { [Op.in]: involved } }, transaction: t })) !==
      involved.length
  )
    throw new UnprocessableError(ERR.unitNotFound, 'Unit not found', [
      { field: 'involvedUnitIds', message: 'Unknown unit' },
    ]);
  const files = [...new Set(input.fileIds ?? [])];
  if (files.length > LIMITS.incidentFiles)
    throw new UnprocessableError(ERR.businessRuleFailed, 'At most 5 photos', [
      { field: 'fileIds', message: '0 to 5' },
    ]);
  const row = await SecurityIncident.create(
    {
      societyId,
      title: input.title.trim().slice(0, 150),
      category: input.category,
      severity: input.severity ?? 'MEDIUM',
      description: input.description,
      occurredAt,
      locationNodeId: input.locationNodeId ?? null,
      locationText: input.locationText ?? null,
      involvedUnitIds: involved,
      source: opts.source,
      sosAlertId: opts.sosAlertId ?? null,
      reportedByUserId: ctx.user!.id,
      assignedToUserId: null,
      actionNote: null,
      closedAt: null,
      closedBy: null,
      closureNote: null,
      helpdeskTicketId: null,
      clientEventId: input.clientEventId ?? null,
      deviceRecordedAt: input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null,
      createdBy: ctx.user!.id,
      updatedBy: ctx.user!.id,
    },
    { transaction: t },
  );
  if (files.length)
    await gatePorts().files.link(ctx, files, 'security_incident', row.id, FILE_PURPOSE.evidence, t);
  await audit(
    ctx,
    {
      action: AUDIT.incidentCreated,
      entityType: ENTITY.incident,
      entityId: row.id,
      entityLabel: row.title,
      after: {
        category: row.category,
        severity: row.severity,
        source: row.source,
        sosAlertId: row.sosAlertId,
        descriptionLength: row.description.length,
      },
      societyId,
    },
    t,
  );
  if (row.severity === 'HIGH' || row.severity === 'CRITICAL')
    notifyAfterCommit(
      t,
      NOTIFY.incidentReported,
      [{ permission: PERM.incidentsEdit }],
      {
        incidentId: row.id,
        title: row.title,
        severity: INCIDENT_SEVERITY_LABEL[row.severity as Severity],
        category: INCIDENT_CATEGORY_LABEL[row.category],
        place: row.locationText,
      },
      { societyId },
    );
  emitAfterCommit(t, roomAdmin(societyId), RT.incidentCreated, {
    incidentId: row.id,
    severity: row.severity,
    category: row.category,
    source: row.source,
  });
  touchReports(t, societyId);
  return { incident: row, duplicate: false };
}
