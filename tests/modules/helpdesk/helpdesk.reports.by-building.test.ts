import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, sequelize, Ticket } from '../../../src/models';
import { helpdeskReports } from '../../../src/modules/helpdesk/helpdesk.public';
import { createTicket } from '../../../src/modules/helpdesk/helpdesk.tickets.core';
import { helpdeskWorld, resetHelpdesk, type HelpdeskWorld } from '../../helpers/helpdesk';

/** `helpdeskReports.openByBuilding` (read-only reader added for module 24 part 24.1, BR-24-39 per-building `issues.open`). */
afterAll(closeDb);
beforeEach(resetHelpdesk);

const run = <T>(fn: (t: import('sequelize').Transaction) => Promise<T>) => sequelize.transaction(fn);
async function personal(w: HelpdeskWorld, unitId: number) {
  const plumbing = await w.cat('Plumbing');
  return run(t =>
    createTicket(
      { ...w.resident, unitIds: [unitId], unitLinks: [{ unitId, relation: 'OWNER' as const }] },
      {
        kind: 'PERSONAL',
        categoryId: plumbing.id,
        unitId,
        title: 'Kitchen tap is leaking',
        description: 'Water drips all day from the kitchen tap',
        urgency: 'NORMAL',
        channel: 'APP',
        reporterRole: 'RESIDENT',
      } as never,
      t,
    ),
  );
}

describe('helpdeskReports.openByBuilding', () => {
  it('counts open tickets per building of the society; terminal tickets and other societies are left out', async () => {
    const w = await helpdeskWorld();
    const other = await helpdeskWorld();
    expect(await helpdeskReports.openByBuilding(w.sid)).toEqual(new Map());
    await personal(w, w.a101);
    await personal(w, w.a201);
    const b = await personal(w, w.b101);
    await personal(other, other.a101);
    expect(await helpdeskReports.openByBuilding(w.sid)).toEqual(
      new Map([
        [w.buildingA.id, 2],
        [w.buildingB.id, 1],
      ]),
    );
    await Ticket.update({ status: 'CANCELLED' } as never, { where: { id: b.id } }); // terminal
    expect(await helpdeskReports.openByBuilding(w.sid)).toEqual(new Map([[w.buildingA.id, 2]]));
    expect((await helpdeskReports.openCounts(w.sid)).open).toBe(2);
  });
});
