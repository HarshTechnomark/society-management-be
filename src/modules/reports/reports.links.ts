import { appUrl } from '../auth/auth.apps';

/**
 * Links carried by module 24 notifications (section 10). `link` is an admin-app path used as the in-app deep link; e-mail bodies carry
 * `emailLink`, the absolute admin URL built with module 02 `appUrl` (a relative path is useless in a mail client).
 * The FE maps `/reports/exports/<jobId>` to the hub with `?export=<jobId>`; schedules open the hub's Scheduled tab.
 */
export const SCHEDULES_LINK = '/reports?tab=scheduled';
export const CHECKS_LINK = '/reports/checks';
export const exportLink = (jobId: string): string => `/reports/exports/${encodeURIComponent(jobId)}`;
export const exportEmailLink = (jobId: string): string =>
  appUrl('ADMIN', `/reports?export=${encodeURIComponent(jobId)}`);
export const adminEmailLink = (path: string): string => appUrl('ADMIN', path);

/** "1 row" / "1,250 rows" (LOW #14: no "1 rows"). */
export const rowsLabel = (n: number): string => `${n.toLocaleString('en-IN')} ${n === 1 ? 'row' : 'rows'}`;
