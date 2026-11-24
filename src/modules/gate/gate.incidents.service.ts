import { Op, type Transaction } from 'sequelize';
import { SecurityIncident, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { pageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { usersWithPermission } from '../access-control/access-control.public';
import { tickets } from '../helpdesk/helpdesk.public';
import {
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  PERM,
  type IncidentCategory,
  type IncidentSource,
  type IncidentStatus,
  type Severity,
} from './gate.constants';
import { createIncident } from './gate.incidents.core';
import { placeholderFiles } from '../societies/societies.ports';
import { gatePorts } from './gate.ports';
import { assertReopenWindow } from './gate.rules';
import { lockRow, nodeNames, societyIdOf, touchReports, unitLabels, userNames } from './gate.shared';
import { incidentActionFor, incidentMachine } from './gate.state';
import { auditTimeline } from './gate.sos.service';
import type { IncidentCreateInput } from './gate.types';

/**
 * Part 17.4 incidents (8.9, 6.8, BR-17-51). Create goes through the foundation `createIncident`; the PATCH walks `incidentMachine` under a row lock
 * with the version check. DTO keys follow the README response contract: `files[{ fileId, url, name }]`, `involvedUnits[{ id, label }]`,
 * `assignedToName`, `reportedByName`, `locationName`.
 */
export async function incidentDtos(rows: SecurityIncident[], t?: Transaction, withFiles = false) {
  if (!rows.length) return [];
  const societyId = rows[0]!.societyId;
  const units = await unitLabels(
    societyId,
    rows.flatMap(r => r.involvedUnitIds ?? []),
    t,
  );
  const nodes = await nodeNames(
    societyId,
    rows.map(r => r.locationNodeId),
    t,
  );
  const users = await userNames(
    rows.flatMap(r => [r.reportedByUserId, r.assignedToUserId, r.closedBy]),
    t,
  );
  const out = [];
  for (const r of rows) {
    const fileIds = gatePorts().files.list('security_incident', r.id);
    // name from the module 01 file metadata (the placeholder store until the files service exists); position as a last resort
    const files: { fileId: number; url: string | null; name: string }[] = [];
    for (const [i, fileId] of fileIds.entries())
      files.push({
        fileId,
        url: withFiles ? ((await gatePorts().files.downloadUrl(fileId, 15))?.url ?? null) : null,
        name: placeholderFiles.get(fileId)?.name ?? `Evidence ${i + 1}`,
      });
    const involved = (r.involvedUnitIds ?? []).map(Number);
    out.push({
      id: r.id,
      title: r.title,
      category: r.category,
      severity: r.severity,
      description: r.description,
      occurredAt: r.occurredAt,
      locationNodeId: r.locationNodeId,
      locationName: r.locationNodeId ? (nodes.get(r.locationNodeId) ?? null) : null,
      locationText: r.locationText,
      involvedUnitIds: involved,
      involvedUnits: involved.map(id => ({ id, label: units.get(id) ?? '' })),
      source: r.source,
      sosAlertId: r.sosAlertId,
      status: r.status,
      reportedByUserId: r.reportedByUserId,
      reportedByName: users.get(r.reportedByUserId) ?? null,
      assignedToUserId: r.assignedToUserId,
      assignedToName: r.assignedToUserId ? (users.get(r.assignedToUserId) ?? null) : null,
      actionNote: r.actionNote,
      closureNote: r.closureNote,
      closedAt: r.closedAt,
      closedByName: r.closedBy ? (users.get(r.closedBy) ?? null) : null,
      helpdeskTicketId: r.helpdeskTicketId,
      fileCount: fileIds.length,
      files,
      version: r.version,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    });
  }
  return out;
}
const one = async (r: SecurityIncident, t?: Transaction) => (await incidentDtos([r], t, true))[0]!;

function incidentLabel(action: string, after: Record<string, unknown>): string | null {
  if (action === AUDIT.incidentCreated) return 'Reported';
  if (action === AUDIT.incidentClosed) return 'Closed';
  if (action !== AUDIT.incidentUpdated) return null;
  if (after.status === 'UNDER_REVIEW') return after.reopened ? 'Reopened' : 'Under review';
  if (after.status === 'ACTION_TAKEN') return 'Action taken';
  if (after.assignedToUserId !== undefined) return after.assignedToUserId ? 'Assigned' : 'Unassigned';
  if (after.severity) return `Severity ${String(after.severity)}`;
  if (after.helpdeskTicketId !== undefined) return 'Linked to a ticket';
  if (after.addedFiles) return 'Evidence added';
  return 'Updated';
}

// ------------------------------------------------------------------ create (gate GUARD, admin ADMIN)
export async function create(ctx: Ctx, input: IncidentCreateInput, source: IncidentSource) {
  return sequelize.transaction(async t => {
    const r = await createIncident(ctx, input, { source }, t);
    return { ...(await one(r.incident, t)), duplicate: r.duplicate };
  });
}

// ------------------------------------------------------------------ PATCH (6.8)
export interface IncidentPatch {
  status?: IncidentStatus;
  severity?: Severity;
  assignedToUserId?: number | null;
  actionNote?: string;
  closureNote?: string;
  helpdeskTicketId?: number | null;
  fileIds?: number[];
  version: number;
}
export async function update(ctx: Ctx, id: number, p: IncidentPatch) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(SecurityIncident, societyId, id, t, ERR.incidentNotFound, p.version);
    const from = row.status;
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const change = (k: keyof SecurityIncident & string, v: unknown) => {
      before[k] = (row as unknown as Record<string, unknown>)[k] ?? null;
      after[k] = v;
      (row as unknown as Record<string, unknown>)[k] = v;
    };
    let closing = false;
    if (p.status && p.status !== from) {
      const action = incidentActionFor(from, p.status);
      const to = incidentMachine.assert(from, action);
      if (action === 'REOPEN') {
        assertReopenWindow(row.closedAt, now());
        after.reopened = true;
        change('closedAt', null);
        change('closedBy', null);
      }
      if (action === 'TAKE_ACTION' && !p.actionNote && !row.actionNote)
        throw new UnprocessableError(ERR.businessRuleFailed, 'Say what action was taken', [
          { field: 'actionNote', message: '5 to 2000 characters' },
        ]);
      if (action === 'CLOSE') {
        if (!p.closureNote)
          throw new UnprocessableError(ERR.businessRuleFailed, 'Add a closure note', [
            { field: 'closureNote', message: '5 to 1000 characters' },
          ]);
        closing = true;
        change('closedAt', now());
        change('closedBy', ctx.user?.id ?? null);
      }
      change('status', to);
    } else if (from === 'CLOSED')
      throw new AppError(409, ERR.invalidState, 'A closed incident can only be reopened');
    if (p.severity && p.severity !== row.severity) change('severity', p.severity);
    if (p.actionNote !== undefined) change('actionNote', p.actionNote);
    if (p.closureNote !== undefined) change('closureNote', p.closureNote);
    if (p.assignedToUserId !== undefined && p.assignedToUserId !== row.assignedToUserId) {
      if (
        p.assignedToUserId &&
        !(await usersWithPermission(societyId, PERM.incidentsEdit)).includes(p.assignedToUserId)
      )
        throw new UnprocessableError(ERR.assigneeNotEligible, 'This person cannot handle incidents', [
          { field: 'assignedToUserId', message: 'Needs security.incidents.edit' },
        ]);
      change('assignedToUserId', p.assignedToUserId);
    }
    if (p.helpdeskTicketId !== undefined && p.helpdeskTicketId !== row.helpdeskTicketId) {
      if (p.helpdeskTicketId && !(await tickets.get(societyId, p.helpdeskTicketId)))
        throw new UnprocessableError(ERR.ticketNotFound, 'Ticket not found', [
          { field: 'helpdeskTicketId', message: 'Unknown ticket' },
        ]);
      change('helpdeskTicketId', p.helpdeskTicketId);
    }
    if (p.fileIds?.length) {
      const have = gatePorts().files.list('security_incident', row.id);
      const add = p.fileIds.filter(f => !have.includes(f));
      if (have.length + add.length > LIMITS.incidentFiles)
        throw new UnprocessableError(ERR.businessRuleFailed, 'At most 5 photos', [
          { field: 'fileIds', message: `${LIMITS.incidentFiles - have.length} more allowed` },
        ]);
      if (add.length) {
        await gatePorts().files.link(ctx, add, 'security_incident', row.id, FILE_PURPOSE.evidence, t);
        after.addedFiles = add.length;
      }
    }
    if (!Object.keys(after).length) return one(row, t);
    row.version += 1;
    row.updatedBy = ctx.user?.id ?? null;
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: closing ? AUDIT.incidentClosed : AUDIT.incidentUpdated,
        entityType: ENTITY.incident,
        entityId: row.id,
        entityLabel: row.title,
        before,
        after: {
          ...after,
          ...(after.actionNote
            ? { actionNote: undefined, actionNoteLength: String(after.actionNote).length }
            : {}),
          ...(after.closureNote
            ? { closureNote: undefined, closureNoteLength: String(after.closureNote).length }
            : {}),
        },
        societyId,
      },
      t,
    );
    touchReports(t, societyId);
    return one(row, t);
  });
}

// ------------------------------------------------------------------ reads
export interface IncidentListQuery {
  status?: IncidentStatus;
  severity?: Severity;
  category?: IncidentCategory;
  source?: IncidentSource;
  from?: string;
  to?: string;
  q?: string;
  page: number;
  limit: number;
  sortBy: 'occurredAt' | 'severity';
  sortOrder: 'asc' | 'desc';
}
const DAY = 86_400_000;
const istStart = (ymd: string) => new Date(`${ymd}T00:00:00.000+05:30`);
export const SEVERITY_ORDER = "FIELD(`severity`,'LOW','MEDIUM','HIGH','CRITICAL')";

export async function list(societyId: number, q: IncidentListQuery) {
  const where: Record<string | symbol, unknown> = { societyId };
  for (const k of ['status', 'severity', 'category', 'source'] as const) if (q[k]) where[k] = q[k];
  if (q.from || q.to)
    where.occurredAt = {
      ...(q.from ? { [Op.gte]: istStart(q.from) } : {}),
      ...(q.to ? { [Op.lt]: new Date(istStart(q.to).getTime() + DAY) } : {}),
    };
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, m => `\\${m}`)}%`;
    where[Op.or] = [{ title: { [Op.like]: like } }, { description: { [Op.like]: like } }];
  }
  const dir = q.sortOrder.toUpperCase();
  const { rows, count } = await SecurityIncident.findAndCountAll({
    where,
    order:
      q.sortBy === 'severity'
        ? [
            [sequelize.literal(SEVERITY_ORDER), dir],
            ['occurredAt', 'DESC'],
            ['id', 'DESC'],
          ]
        : [
            ['occurredAt', dir],
            ['id', dir],
          ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await incidentDtos(rows), pagination: pageMeta(q.page, q.limit, count) };
}

export async function detail(societyId: number, id: number) {
  const row = await SecurityIncident.findOne({ where: { id, societyId } });
  if (!row) throw new NotFoundError(ERR.incidentNotFound, 'Incident not found');
  const timeline = await auditTimeline(societyId, ENTITY.incident, row.id, incidentLabel, (action, r) =>
    action === AUDIT.incidentClosed ? row.closureNote : r.reason,
  );
  return { ...(await one(row)), timeline };
}
