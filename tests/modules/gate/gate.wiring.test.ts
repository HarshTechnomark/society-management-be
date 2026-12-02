import { beforeAll, describe, expect, it } from 'vitest';
import { sequelize } from '../../../src/models';
import { metaFor } from '../../../src/modules/communication/communication.registry';
import { NOTIFY } from '../../../src/modules/gate/gate.constants';
import { exportRow, gateExportProvider, GATE_TABLES } from '../../../src/modules/gate/gate.exports';
import { purgeGate, PURGE_TABLES } from '../../../src/modules/gate/gate.purge';
import { registerGate } from '../../../src/modules/gate/gate.public';
import { GATE_TEMPLATES } from '../../../src/modules/gate/gate.notify.templates';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { raiseSos, resolveSos } from '../../../src/modules/gate/gate.sos.core';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { ceid, gateWorld, gcount, resetGate, type GateWorld } from '../../helpers/gate';

let w: GateWorld;
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
}, 120_000);

describe('registerGate and module 05 contract', () => {
  it('is idempotent and registers the 24 templates as real definitions', () => {
    registerGate();
    registerGate();
    expect(GATE_TEMPLATES).toHaveLength(24);
    for (const key of Object.values(NOTIFY)) {
      const m = metaFor(key);
      expect(m?.module).toBe('17');
      expect(Object.keys(m!.text)).toContain('en-IN');
    }
    expect(metaFor(NOTIFY.sosRaised)!.deliveryClass).toBe('SAFETY');
  });

  it('exports drop secrets and mask mobiles', () => {
    expect(gateExportProvider.tables.map(t => t.name)).toEqual([...GATE_TABLES]);
    expect(exportRow('visitors', { id: 1, mobile: '9812345678', mobileHash: 'h' })).toEqual({
      id: 1,
      mobile: '98XXXXX678',
    });
    expect(
      exportRow('guard_devices', {
        id: 1,
        guardPins: [],
        deviceTokenHash: 'x',
        pairingCodeHash: 'y',
        name: 'T',
      }),
    ).toEqual({ id: 1, name: 'T' });
    expect(
      Object.keys(
        exportRow('visitor_passes', { id: 1, codeHash: 'a', codeEnc: 'b', qrNonce: 'c', activeCodeKey: 'd' }),
      ),
    ).toEqual(['id']);
    expect(
      Object.keys(exportRow('deliveries', { id: 1, collectCodeHash: 'a', collectCodeEnc: 'b' })),
    ).toEqual(['id']);
  });

  it('purge deletes every table of the society, SOS and incident links included', async () => {
    await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: 'CAB',
          name: 'Cab Driver',
          mobile: '9812377777',
          unitIds: [w.a101],
          admitMode: 'PHONE_APPROVED',
          decidedByName: 'Riya',
        },
        t,
      ),
    );
    const s = await sequelize.transaction(t =>
      raiseSos(w.resident, { via: 'RESIDENT_APP' }, { category: 'SECURITY' }, t),
    );
    await sequelize.transaction(t =>
      resolveSos(w.guard, s.id, { outcome: 'FALSE_ALARM', note: 'Kids playing', createIncident: true }, t),
    );
    const r = await purgeGate(w.sid);
    expect(r.deleted).toBeGreaterThanOrEqual(5);
    for (const table of PURGE_TABLES) expect(await gcount(table, w.sid)).toBe(0);
  });
});
