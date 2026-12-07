import { AppError, ValidationError } from '../../utils/errors';
import { ERR, type GstRegistrationType } from './vendors.constants';

/** PURE checks of BR-21-2 (GSTIN), BR-21-3 (PAN), BR-21-4 (registration type), BR-21-6 (IFSC) and BR-21-22 (GST state code). */
export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const STATE_CODE_RE = /^(0[1-9]|[12]\d|3[0-8]|97)$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** BR-21-2 check character of the first 14 characters. */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = CHARS.indexOf(first14[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36]!;
}
/** BR-21-2: format, state code 01–38 or 97, and the check character (input already trimmed and uppercased). */
export function isValidGstin(g: string): boolean {
  return GSTIN_RE.test(g) && STATE_CODE_RE.test(g.slice(0, 2)) && gstinCheckChar(g.slice(0, 14)) === g[14];
}
export const isValidPan = (p: string): boolean => PAN_RE.test(p);
export const isValidIfsc = (i: string): boolean => IFSC_RE.test(i);
/** PAN inside a GSTIN (characters 3–12). */
export const panOfGstin = (g: string): string => g.slice(2, 12);

export interface TaxIdsInput {
  gstRegistrationType: GstRegistrationType;
  gstin?: string | null;
  pan?: string | null;
  stateCode?: string | null;
}
/**
 * BR-21-2 … 4 combined: returns the normalised `{ gstin, pan, stateCode }` or throws `400 INVALID_GSTIN` / `INVALID_PAN` / `GSTIN_PAN_MISMATCH` /
 * `VALIDATION_FAILED` (registration type vs GSTIN, state code differs from the GSTIN, no state code at all).
 */
export function normaliseTaxIds(i: TaxIdsInput): {
  gstin: string | null;
  pan: string | null;
  stateCode: string;
} {
  const gstin = i.gstin ? i.gstin.trim().toUpperCase() : null;
  let pan = i.pan ? i.pan.trim().toUpperCase() : null;
  if (gstin && !isValidGstin(gstin))
    throw new AppError(400, ERR.invalidGstin, 'GSTIN is not valid', [
      { field: 'gstin', message: 'Check the GSTIN' },
    ]);
  if (pan && !isValidPan(pan))
    throw new AppError(400, ERR.invalidPan, 'PAN is not valid', [{ field: 'pan', message: 'Check the PAN' }]);
  if (i.gstRegistrationType === 'UNREGISTERED' && gstin)
    throw new ValidationError([{ field: 'gstin', message: 'An unregistered vendor has no GSTIN' }]);
  if (i.gstRegistrationType !== 'UNREGISTERED' && !gstin)
    throw new ValidationError([{ field: 'gstin', message: 'GSTIN is required for a registered vendor' }]);
  if (gstin && pan && panOfGstin(gstin) !== pan)
    throw new AppError(400, ERR.gstinPanMismatch, 'PAN does not match the GSTIN', [
      { field: 'pan', message: 'Must equal GSTIN characters 3 to 12' },
    ]);
  if (gstin && !pan) pan = panOfGstin(gstin);
  let stateCode = i.stateCode ?? null;
  if (gstin) {
    if (stateCode && stateCode !== gstin.slice(0, 2))
      throw new ValidationError([{ field: 'stateCode', message: 'Must match the GSTIN state code' }]);
    stateCode = gstin.slice(0, 2);
  }
  if (!stateCode)
    throw new ValidationError([{ field: 'stateCode', message: 'State is required when there is no GSTIN' }]);
  return { gstin, pan, stateCode };
}

/** GST state codes by state / UT name (BR-21-22 fallback when the society has no GSTIN). Lower-case keys. */
export const GST_STATE_CODES: Readonly<Record<string, string>> = {
  'jammu and kashmir': '01',
  'himachal pradesh': '02',
  punjab: '03',
  chandigarh: '04',
  uttarakhand: '05',
  haryana: '06',
  delhi: '07',
  rajasthan: '08',
  'uttar pradesh': '09',
  bihar: '10',
  sikkim: '11',
  'arunachal pradesh': '12',
  nagaland: '13',
  manipur: '14',
  mizoram: '15',
  tripura: '16',
  meghalaya: '17',
  assam: '18',
  'west bengal': '19',
  jharkhand: '20',
  odisha: '21',
  chhattisgarh: '22',
  'madhya pradesh': '23',
  gujarat: '24',
  'dadra and nagar haveli and daman and diu': '26',
  maharashtra: '27',
  karnataka: '29',
  goa: '30',
  lakshadweep: '31',
  kerala: '32',
  'tamil nadu': '33',
  puducherry: '34',
  'andaman and nicobar islands': '35',
  telangana: '36',
  'andhra pradesh': '37',
  ladakh: '38',
  'other territory': '97',
};
/** BR-21-22: the society's GST state code (GSTIN first two digits, else the code of the state name), or null. */
export function societyStateCode(s: { gstin?: string | null; state?: string | null }): string | null {
  if (s.gstin && /^\d{2}/.test(s.gstin)) return s.gstin.slice(0, 2);
  const key = (s.state ?? '').trim().toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' ');
  return GST_STATE_CODES[key] ?? null;
}
