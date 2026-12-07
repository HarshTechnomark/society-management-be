import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Transaction } from 'sequelize';
import { Asset, Ticket, TicketAssignment, WorkOrder, closeDb, sequelize } from '../../../src/models';
import { assignTicket, createTicket, unassignTicket } from '../../../src/modules/helpdesk/helpdesk.public';
import { userActor } from '../../../src/modules/helpdesk/helpdesk.shared';
import type { CallerTypes } from '../../../src/modules/helpdesk/helpdesk.types';
import { workOrders } from '../../../src/modules/vendors/vendors.public';
import { helpdeskWorld, type HelpdeskWorld } from '../../helpers/helpdesk';
import { makeAsset, makeVendor, resetVendors, vendorFile } from '../../helpers/vendors';
import { memberUser, as, login } from '../../helpers/access';

afterAll(closeDb);

const run = <T>(fn: (t: Transaction) => Promise<T>) => sequelize.transaction(fn);

describe('module 21 ticket hand-off (part 21.4, 8.10 createFromTicket / cancelForTicket, BR-21-57, BR-21-75)', () => {
  let w: HelpdeskWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await helpdeskWorld();
  });
  const admin = () => userActor(w.admin, new Set(['ADMIN']) as unknown as CallerTypes);
  async function ticket(over: Record<string, unknown> = {}) {
    const lift = await w.cat('Lift');
    const stopped = await w.sub('Lift', 'Lift stopped');
    return run(t =>
      createTicket(
        w.admin,
        {
          kind: 'BUILDING',
          categoryId: lift.id,
          subCategoryId: stopped.id,
          locationNodeId: w.buildingA.locationNodeId,
          urgency: 'EMERGENCY',
          channel: 'GATE',
          reporterRole: 'GUARD',
          ...over,
        } as never,
        t,
      ),
    );
  }

  it('T21-27 a VENDOR assignment in module 15 creates the work order; verifying it resolves the ticket', async () => {
    const vendor = await makeVendor(w.sid, { legalName: 'Shree Lifts' });
    const r = await ticket();
    await run(t => assignTicket(w.admin, r.id, admin(), { type: 'VENDOR', vendorId: vendor.id }, t));
    const wo = (await WorkOrder.findOne({ where: { ticketId: r.id } }))!;
    expect(wo).toMatchObject({
      source: 'TICKET',
      assigneeType: 'VENDOR',
      assigneeVendorId: vendor.id,
      status: 'ASSIGNED',
    });
    expect(wo.workOrderNo).toBe('WO/2026-27/000001');
    const asg = await TicketAssignment.findOne({ where: { ticketId: r.id, endedAt: null } });
    expect(asg?.workOrderId).toBe(wo.id);
    // one non-terminal work order per ticket
    await expect(
      run(t =>
        workOrders.createFromTicket(
          w.admin,
          {
            ticketId: r.id,
            vendorId: vendor.id,
            title: 'Again',
            priority: 'P2',
            dueAt: new Date('2026-11-20T10:00:00Z'),
          },
          t,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'WORK_ORDER_EXISTS_FOR_TICKET' });

    // the office completes and a second user verifies through HTTP
    const fmUser = await memberUser(w.society, 'facility_manager', { name: 'FM Two' });
    const fm = as(await login(fmUser));
    const chair = as(await login(w.adminUser));
    const photo = vendorFile(w.sid, fmUser.id, 'WORK_PHOTO', { contentType: 'image/png' });
    expect((await fm('post', `/work-orders/${wo.id}/status`, { action: 'START', version: 1 })).status).toBe(
      200,
    );
    const done = await fm('post', `/work-orders/${wo.id}/status`, {
      action: 'COMPLETE',
      completionNote: 'Rope tension adjusted',
      fileIds: [photo],
      version: 2,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // verify calls module 15's hook: it starts the ASSIGNED ticket for the assignee and resolves it
    const ok = await chair('post', `/work-orders/${wo.id}/verify`, { decision: 'APPROVE', version: 3 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.ticket).toEqual({ id: r.id, title: expect.any(String) });
    expect((await Ticket.findByPk(r.id))!.status).toBe('RESOLVED');
  });

  it('8.21 the ticket assign picker lists the ACTIVE vendors (module 15 GET /tickets/assignees)', async () => {
    const lift = await makeVendor(w.sid, { legalName: 'Shree Lifts' });
    await makeVendor(w.sid, { legalName: 'Old Lifts', status: 'SUSPENDED' });
    const chair = as(await login(w.adminUser));
    const r = await chair('get', '/tickets/assignees?type=VENDOR');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.vendors).toEqual([
      { vendorId: lift.id, name: 'Shree Lifts', category: lift.primaryCategory },
    ]);
    expect((await chair('get', '/tickets/assignees?type=VENDOR&q=zzz')).body.data.vendors).toEqual([]);
  });

  it('BR-21-75 cancel from this module calls module 15 back; module 15 unassign cancels without a callback', async () => {
    const vendor = await makeVendor(w.sid);
    const r = await ticket();
    await run(t => assignTicket(w.admin, r.id, admin(), { type: 'VENDOR', vendorId: vendor.id }, t));
    const wo = (await WorkOrder.findOne({ where: { ticketId: r.id } }))!;
    const chair = as(await login(w.adminUser));
    const c = await chair('post', `/work-orders/${wo.id}/cancel`, {
      reason: 'Vendor cannot come today',
      version: wo.version,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect((await Ticket.findByPk(r.id))!.status).toBe('OPEN');
    expect(
      (await TicketAssignment.findOne({ where: { ticketId: r.id, workOrderId: wo.id } }))!.endedAt,
    ).toBeTruthy();

    const r2 = await ticket({ locationNodeId: w.buildingB.locationNodeId });
    await run(t => assignTicket(w.admin, r2.id, admin(), { type: 'VENDOR', vendorId: vendor.id }, t));
    const wo2 = (await WorkOrder.findOne({ where: { ticketId: r2.id } }))!;
    const tk = (await Ticket.findByPk(r2.id))!;
    await run(t => unassignTicket(w.admin, r2.id, admin(), { version: tk.version, note: 'Wrong vendor' }, t));
    expect(await WorkOrder.findByPk(wo2.id)).toMatchObject({ status: 'CANCELLED' });
    // a terminal work order is a no-op
    await run(t => workOrders.cancelForTicket(w.admin, wo2.id, 'Again from the ticket', t));
    await expect(
      run(t => workOrders.cancelForTicket(w.admin, 999999, 'Missing work order', t)),
    ).rejects.toMatchObject({
      status: 404,
      code: 'WORK_ORDER_NOT_FOUND',
    });
  });

  it('8.10 createFromTicket: P1 with an asset is BREAKDOWN (asset moves), vendor and plan checks', async () => {
    const vendor = await makeVendor(w.sid);
    const lift = await makeAsset(w.sid, { category: 'LIFT' });
    const r = await ticket();
    const out = await run(t =>
      workOrders.createFromTicket(
        w.admin,
        {
          ticketId: r.id,
          vendorId: vendor.id,
          title: 'Lift 2 stopped',
          priority: 'P1',
          assetId: lift.id,
          dueAt: new Date('2026-11-16T12:00:00Z'),
        },
        t,
      ),
    );
    expect(out.workOrderNo).toBe('WO/2026-27/000001');
    expect(await WorkOrder.findByPk(out.workOrderId)).toMatchObject({
      workType: 'BREAKDOWN',
      priority: 'P1',
      assetId: lift.id,
    });
    expect((await Asset.findByPk(lift.id))!.status).toBe('BREAKDOWN');
    const off = await makeVendor(w.sid, { status: 'SUSPENDED' });
    const r2 = await ticket({ locationNodeId: w.buildingB.locationNodeId });
    await expect(
      run(t =>
        workOrders.createFromTicket(
          w.admin,
          {
            ticketId: r2.id,
            vendorId: off.id,
            title: 'x',
            priority: 'P3',
            dueAt: new Date('2026-11-20T10:00:00Z'),
          },
          t,
        ),
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VENDOR_NOT_ACTIVE' });
    await expect(
      run(t =>
        workOrders.createFromTicket(
          w.admin,
          {
            ticketId: r2.id,
            vendorId: 999999,
            title: 'x',
            priority: 'P3',
            dueAt: new Date('2026-11-20T10:00:00Z'),
          },
          t,
        ),
      ),
    ).rejects.toMatchObject({ status: 404, code: 'VENDOR_NOT_FOUND' });
    const std = await helpdeskWorld('STANDARD');
    const v2 = await makeVendor(std.sid);
    await expect(
      run(t =>
        workOrders.createFromTicket(
          std.admin,
          {
            ticketId: r2.id,
            vendorId: v2.id,
            title: 'x',
            priority: 'P3',
            dueAt: new Date('2026-11-20T10:00:00Z'),
          },
          t,
        ),
      ),
    ).rejects.toMatchObject({ status: 402 });
  });
});
