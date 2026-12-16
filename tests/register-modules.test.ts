import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Op } from 'sequelize';
import { closeDb, NotificationTemplate } from '../src/models';
import { registerModules } from '../src/register-modules';
import { syncTemplates } from '../src/modules/communication/communication.public';
// not the community templates file itself: importing it registers its templates, which would hide a module missing from registerModules()
import { FUTURE_TEMPLATES } from '../src/modules/communication/communication.registry.future';

afterAll(closeDb);

const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

describe('start-up registration shared by the server, the worker and the seed (browser test m26 HIGH-1)', () => {
  it('server.ts, worker.ts and scripts/seed.ts call registerModules() and keep no own register list', () => {
    for (const file of ['src/server.ts', 'src/worker.ts', 'scripts/seed.ts']) {
      const text = src(file);
      expect(text, file).toMatch(/registerModules\(\);/);
      expect(text, file).not.toMatch(/\bregister(Community|Resident|Gate|Reports|Communication)\(\)/);
    }
    // the seed registers before it syncs the templates
    const seed = src('scripts/seed.ts');
    expect(seed.indexOf('registerModules();')).toBeLessThan(seed.indexOf('seedCommunication()'));
  });

  it('after the seed path (registerModules, then templates:sync) the community and resident templates are real, not placeholders', async () => {
    registerModules();
    await NotificationTemplate.destroy({ where: { templateKey: { [Op.like]: 'community.%' } } });
    await NotificationTemplate.destroy({
      where: { templateKey: ['gate.sync_rejected', 'gate.device_clock_wrong'] },
    });
    await syncTemplates();
    const rows = await NotificationTemplate.findAll({
      where: { templateKey: { [Op.like]: 'community.%' }, locale: 'en-IN' },
    });
    expect(rows).toHaveLength(FUTURE_TEMPLATES.filter(f => f[1].startsWith('community.')).length);
    for (const r of rows) {
      expect(r.inAppTitle, r.templateKey).toBeTruthy();
      expect(r.inAppBody, r.templateKey).toBeTruthy();
      expect(r.deepLink, r.templateKey).toMatch(/^\{\{(link|adminLink)\}\}$/);
      expect(r.module, r.templateKey).toBe('26');
    }
    const resident = await NotificationTemplate.findAll({
      where: { templateKey: { [Op.like]: 'resident.%' }, locale: 'en-IN' },
    });
    for (const r of resident) expect(r.inAppTitle, r.templateKey).toBeTruthy();
    // module 27: the sync templates are real (module 27, four locales), not the module 16 placeholders
    const sync = await NotificationTemplate.findAll({
      where: { templateKey: ['gate.sync_rejected', 'gate.device_clock_wrong'] },
    });
    expect(sync).toHaveLength(8);
    for (const r of sync) {
      expect(r.module, r.templateKey).toBe('27');
      expect(r.inAppBody, r.templateKey).toContain('{{deviceName}}');
    }
    // a second sync writes nothing (idempotent, as the server runs it at every start)
    expect((await syncTemplates()).written).toBe(0);
  });
});
