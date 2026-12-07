import { randomInt } from 'node:crypto';
import {
  ALWAYS_MANAGE_ROLE_KEYS,
  CATEGORY_RETENTION,
  COMMITTEE_ROLE_KEYS,
  LIMITS,
  type AccessMode,
  type DocumentCategory,
  type RetentionClass,
  type ViewerClass,
} from './documents.constants';

/** Pure helpers of module 23 (no DB, no clock): every part uses these; unit-testable without a world. */

// ------------------------------------------------------------------ folder visibility (BR-23-2)
export interface FolderViewer {
  viewerClass: ViewerClass;
  /** Society-scope role key of a staff viewer (null for residents). */
  roleKey: string | null;
  /** Resident with an active OWNER or CO_OWNER link (OWNERS_ONLY). */
  isOwner: boolean;
}
export interface FolderAccess {
  accessMode: AccessMode;
  roleKeys: string[] | null;
}
/** Chairman and Secretary see and manage every folder (BR-23-2 "nobody can lock them out"). */
export const alwaysManages = (roleKey: string | null): boolean =>
  !!roleKey && (ALWAYS_MANAGE_ROLE_KEYS as readonly string[]).includes(roleKey);

/** BR-23-2: may this viewer see a folder with this access? Guards, staff of gate / work scope never reach here (no permission). */
export function folderVisibleTo(folder: FolderAccess, viewer: FolderViewer): boolean {
  if (viewer.viewerClass === 'STAFF') {
    if (alwaysManages(viewer.roleKey)) return true;
    switch (folder.accessMode) {
      case 'COMMITTEE_ONLY':
        return !!viewer.roleKey && (COMMITTEE_ROLE_KEYS as readonly string[]).includes(viewer.roleKey);
      case 'ROLES':
        return !!viewer.roleKey && (folder.roleKeys ?? []).includes(viewer.roleKey);
      case 'ALL_MEMBERS':
      case 'OWNERS_ONLY':
        return true;
    }
  }
  if (folder.accessMode === 'ALL_MEMBERS') return true;
  if (folder.accessMode === 'OWNERS_ONLY') return viewer.isOwner;
  return false;
}

// ------------------------------------------------------------------ retention (BR-23-10)
export const retentionOf = (category: DocumentCategory): RetentionClass => CATEGORY_RETENTION[category];

const addYears = (ymd: string, years: number): string => {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  // 29 Feb + n years → 28 Feb when the target year is not a leap year
  const last = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
  return `${String(y + years).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
};
/** End year of `2025-26` → 2026. */
export const fyEndYear = (fy: string): number => Number(fy.slice(0, 4)) + 1;

/**
 * BR-23-10 `retainUntil`: FINANCIAL and AUDIT_REPORT → 31 March of (FY end year + 8); INSURANCE, AMC, LICENCE, CONTRACT → (`validUntil`
 * else creation date) + 8 years; NOTICE → creation date + 3 years; other categories → null. `createdOn` is the society-local date.
 */
export function retainUntilOf(input: {
  category: DocumentCategory;
  financialYear?: string | null;
  validUntil?: string | null;
  createdOn: string;
}): string | null {
  switch (input.category) {
    case 'FINANCIAL':
    case 'AUDIT_REPORT':
      return input.financialYear ? `${fyEndYear(input.financialYear) + 8}-03-31` : null;
    case 'INSURANCE':
    case 'AMC':
    case 'LICENCE':
    case 'CONTRACT':
      return addYears(input.validUntil ?? input.createdOn, 8);
    case 'NOTICE':
      return addYears(input.createdOn, 3);
    default:
      return null;
  }
}

// ------------------------------------------------------------------ financial year
/** `^\d{4}-\d{2}$` where the second part is the first + 1 modulo 100 (`2025-26`, `2099-00`). */
export function isFinancialYear(v: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(v)) return false;
  return (Number(v.slice(0, 4)) + 1) % 100 === Number(v.slice(5, 7));
}
/** Financial year (April to March) of a `YYYY-MM-DD` date. */
export function financialYearOf(ymd: string): string {
  const y = Number(ymd.slice(0, 4));
  const start = Number(ymd.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ masking (BR-23-25, BR-23-45)
/** "Ramesh Kumar Shah" → "R*** K*** S***" (first letter of each word then `***`). */
export const maskHolderName = (name: string): string =>
  name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(w => `${[...w][0]}***`)
    .join(' ');
/** `9876543210` → `******3210`; null stays null. */
export const maskMobile = (mobile: string | null | undefined): string | null =>
  mobile ? `${'*'.repeat(Math.max(0, mobile.length - 4))}${mobile.slice(-4)}` : null;

// ------------------------------------------------------------------ verification code (BR-23-24)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
/** 16 characters `^[A-Za-z0-9]{16}$` from a CSPRNG (no look-alike characters). Unique key `uq_cr_verify` / `uq_sc_verify` catches clashes. */
export const newVerifyCode = (): string =>
  Array.from({ length: LIMITS.verifyCodeLength }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(
    '',
  );
export const isVerifyCode = (v: string): boolean => /^[A-Za-z0-9]{16}$/.test(v);

// ------------------------------------------------------------------ dates and labels
/** Whole days from `from` to `to` (both `YYYY-MM-DD`; negative when `to` is earlier). */
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
export const addDays = (ymd: string, days: number): string =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Due 31 Oct 2026" (7.8 `periodLabel` of a one-time or source occurrence). */
export const dueLabel = (ymd: string): string =>
  `Due ${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
/** "14 Dec 2026" (dates inside notification texts). */
export const dayLabel = (ymd: string): string => dueLabel(ymd).slice(4);
/** "Oct 2026" (monthly), "FY 2025-26" (yearly on an FY anchor). */
export const monthLabel = (ymd: string): string =>
  `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
export const fyLabel = (fy: string): string => `FY ${fy}`;
/** Percent string with 2 decimals (`"60.00"`), 0 when the base is 0. */
export const percentText = (part: number, whole: number): string =>
  whole > 0 ? ((part * 100) / whole).toFixed(2) : '0.00';
