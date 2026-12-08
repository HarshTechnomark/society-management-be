import type { Ctx } from '../../types/context';
import { PERM, PII_COLUMN_TYPES, type PiiClass } from './reports.constants';
import type { ColumnDef } from './reports.registry';

/**
 * BR-24-14 / 15 masking. Phones keep the first two and last three digits (`98XXXXX111`), e-mails the first letter of the local part
 * (`a***@gmail.com`), PANs the last four characters (`XXXXXX234F`). Module 24 re-masks every PHONE / EMAIL column after the read (README D9).
 */
export function maskPhone(v: unknown): unknown {
  if (typeof v !== 'string' || !v) return v;
  // owner readers already mask (`98XXXXX691`): masking that again would leave only `XXXXX`
  if (/[Xx*]/.test(v)) return v;
  const digits = v.replace(/\D/g, '');
  if (digits.length < 6) return 'X'.repeat(digits.length);
  const ten = digits.slice(-10);
  return `${ten.slice(0, 2)}${'X'.repeat(ten.length - 5)}${ten.slice(-3)}`;
}
export function maskEmail(v: unknown): unknown {
  if (typeof v !== 'string' || !v.includes('@')) return v;
  if (v.includes('***@')) return v; // already masked by the owner
  const [local, domain] = v.split('@') as [string, string];
  return `${local.slice(0, 1)}***@${domain}`;
}
export function maskPan(v: unknown): unknown {
  if (typeof v !== 'string' || !v) return v;
  return `${'X'.repeat(Math.max(0, v.length - 4))}${v.slice(-4)}`;
}

/** Masks the PHONE and EMAIL columns of every row unless `piiClass` is `unmasked`. Returns new row objects. */
export function maskRows<T extends Record<string, unknown>>(
  rows: T[],
  columns: readonly ColumnDef[],
  piiClass: PiiClass,
): T[] {
  if (piiClass === 'unmasked') return rows;
  const pii = columns.filter(c => PII_COLUMN_TYPES.includes(c.type));
  if (!pii.length) return rows;
  return rows.map(r => {
    const out: Record<string, unknown> = { ...r };
    for (const c of pii)
      if (c.key in out) out[c.key] = c.type === 'PHONE' ? maskPhone(out[c.key]) : maskEmail(out[c.key]);
    return out as T;
  });
}

/**
 * The PII class module 24 derives (5.4 convention; never from the client). Screen: unmasked with `residents.contacts.view`. Export: also
 * needs `unmasked: true` (the step-up is checked by the route). Scheduled runs, committee packs and snapshot jobs pass `system: true`.
 */
export function piiClassFor(
  ctx: Ctx,
  opts: { export?: boolean; unmasked?: boolean; system?: boolean } = {},
): PiiClass {
  if (opts.system) return 'masked';
  if (!ctx.permissions?.has(PERM.contactsView)) return 'masked';
  if (opts.export) return opts.unmasked ? 'unmasked' : 'masked';
  return 'unmasked';
}
