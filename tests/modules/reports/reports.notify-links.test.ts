import { describe, expect, it } from 'vitest';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { renderChannels } from '../../../src/modules/communication/communication.render';
import { NOTIFY } from '../../../src/modules/reports/reports.constants';
import {
  adminEmailLink,
  exportEmailLink,
  exportLink,
  rowsLabel,
  SCHEDULES_LINK,
} from '../../../src/modules/reports/reports.links';

const defOf = (key: string) => codeDefinitions().find(d => d.key === key)!;
const render = (key: string, data: Record<string, unknown>) => {
  const d = defOf(key);
  return renderChannels(d.text['en-IN']!, d.variables, data, { tz: 'Asia/Kolkata', deepLink: d.deepLink });
};

describe('module 24 notification links and texts (HIGH #1, LOW #14, LOW #16)', () => {
  it('rowsLabel: "1 row", "12 rows", Indian grouping', () => {
    expect(rowsLabel(1)).toBe('1 row');
    expect(rowsLabel(0)).toBe('0 rows');
    expect(rowsLabel(12)).toBe('12 rows');
    expect(rowsLabel(125000)).toBe('1,25,000 rows');
  });

  it('export ready: deep link to the job, absolute admin link in the e-mail, singular row', () => {
    const r = render(NOTIFY.exportReady, {
      reportName: 'Payments register',
      format: 'CSV',
      rows: 1,
      rowsLabel: rowsLabel(1),
      link: exportLink('rx_1'),
      emailLink: exportEmailLink('rx_1'),
      expiresAt: '2026-12-15T00:00:00.000Z',
    });
    expect(r.deepLink).toBe('/reports/exports/rx_1');
    expect(r.inApp!.body).toMatch(/^1 row as CSV\./);
    expect(r.email!.text).toMatch(/\(1 row\) is ready: https?:\/\/[^/ ]+\/reports\?export=rx_1\./);
    expect(r.email!.text).not.toContain(' /reports');
  });

  it('export failed and scheduled delivery open the export; schedule notices open the Scheduled tab', () => {
    expect(
      render(NOTIFY.exportFailed, {
        reportName: 'Dues',
        errorCode: 'EXPORT_TIMEOUT',
        link: exportLink('rx_2'),
      }).deepLink,
    ).toBe('/reports/exports/rx_2');
    const del = render(NOTIFY.scheduledDelivery, {
      scheduleName: 'Weekly',
      reportName: 'Dues',
      format: 'PDF',
      periodLabel: 'Nov 2026',
      link: exportLink('rx_3'),
      emailLink: exportEmailLink('rx_3'),
      expiresAt: '2026-12-15T00:00:00.000Z',
    });
    expect(del.deepLink).toBe('/reports/exports/rx_3');
    expect(del.email!.text).toMatch(/https?:\/\/[^/ ]+\/reports\?export=rx_3/);
    for (const key of [NOTIFY.scheduleFailed, NOTIFY.schedulePaused]) {
      const r = render(key, {
        scheduleName: 'Weekly',
        errorCode: 'EXPORT_TIMEOUT',
        consecutiveFailures: 2,
        pauseReason: 'Too many failures',
        link: SCHEDULES_LINK,
        emailLink: adminEmailLink(SCHEDULES_LINK),
      });
      expect(r.deepLink, key).toBe('/reports?tab=scheduled');
      expect(r.email!.text, key).toMatch(/https?:\/\/[^/ ]+\/reports\?tab=scheduled\.$/);
    }
    for (const key of Object.values(NOTIFY)) expect(defOf(key).variables, key).toHaveProperty('link');
  });
});
