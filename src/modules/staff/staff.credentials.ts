import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { env } from '../../lib/env';
import { AppError } from '../../utils/errors';
import { LIMITS, type PersonType } from './staff.constants';

/**
 * Credentials of module 20 (BR-20-21 passcodes, BR-20-22 QR cards, BR-20-33 rotating self check-in codes). PURE apart from the key and
 * `crypto.randomInt`. Key: env `STAFF_CREDENTIAL_KEY` (base64, 32 bytes, required in production); development and tests fall back to a fixed
 * built-in key when it is unset (same as `accounts.bank.crypto.ts`). Never log a passcode, a mac or a code; never put them in audit rows.
 */
const DEV_KEY = createHash('sha256').update('societyapp-dev-staff-credential-key').digest();

export function credentialKey(): Buffer {
  const raw = env().STAFF_CREDENTIAL_KEY;
  if (raw) return Buffer.from(raw, 'base64');
  if (env().NODE_ENV === 'production')
    throw new AppError(500, 'STAFF_KEY_UNAVAILABLE', 'The staff credential key is not available');
  return DEV_KEY;
}

const hmac = (data: string): Buffer => createHmac('sha256', credentialKey()).update(data, 'utf8').digest();
const mac16 = (data: string): string => hmac(data).subarray(0, 16).toString('base64url');
function sameMac(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

// ------------------------------------------------------------------ BR-20-21 passcodes
export const STAFF_PASSCODE = /^[1-4]\d{5}$/;
export const HELP_PASSCODE = /^[5-9]\d{5}$/;
export const isPasscode = (s: unknown): s is string => typeof s === 'string' && /^\d{6}$/.test(s);
/** The table a passcode belongs to (first digit 1–4 staff, 5–9 help; 0 never issued). */
export function passcodeOwner(passcode: string): PersonType | null {
  if (STAFF_PASSCODE.test(passcode)) return 'STAFF';
  if (HELP_PASSCODE.test(passcode)) return 'HELP';
  return null;
}
/** A fresh 6-digit passcode from `crypto.randomInt` (staff `^[1-4]\d{5}$`, help `^[5-9]\d{5}$`; T20-01). */
export function drawPasscode(
  personType: PersonType,
  rnd: (min: number, max: number) => number = randomInt,
): string {
  return String(personType === 'STAFF' ? rnd(100_000, 500_000) : rnd(500_000, 1_000_000));
}
/** `passcodeLookup` = HMAC-SHA256(key, `societyId:passcode`) hex (64 characters). */
export const passcodeLookup = (societyId: number, passcode: string): string =>
  hmac(`${societyId}:${passcode}`).toString('hex');

const aad = (societyId: number) => Buffer.from(`staff_passcode|${societyId}`, 'utf8');
/** `passcodeEnc` = AES-256-GCM `iv (12) + tag (16) + ciphertext`, bound to the society (AAD). */
export function encryptPasscode(societyId: number, passcode: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', credentialKey(), iv);
  c.setAAD(aad(societyId));
  const enc = Buffer.concat([c.update(passcode, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
export function decryptPasscode(societyId: number, blob: Buffer): string {
  const d = createDecipheriv('aes-256-gcm', credentialKey(), blob.subarray(0, 12));
  d.setAAD(aad(societyId));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
}
/** Both stored columns of a new passcode. */
export function sealPasscode(
  societyId: number,
  passcode: string,
): { passcodeLookup: string; passcodeEnc: Buffer } {
  return {
    passcodeLookup: passcodeLookup(societyId, passcode),
    passcodeEnc: encryptPasscode(societyId, passcode),
  };
}

// ------------------------------------------------------------------ BR-20-22 QR cards
const typeLetter = (t: PersonType): 'S' | 'H' => (t === 'STAFF' ? 'S' : 'H');
/** `SA1.<societyId>.<S|H>.<personId>.<qrVersion>.<mac>`; no personal data. */
export function qrPayload(
  societyId: number,
  personType: PersonType,
  personId: number,
  qrVersion: number,
): string {
  const t = typeLetter(personType);
  return `SA1.${societyId}.${t}.${personId}.${qrVersion}.${mac16(`SA1|${societyId}|${t}|${personId}|${qrVersion}`)}`;
}
const QR = /^SA1\.([1-9]\d{0,19})\.([SH])\.([1-9]\d{0,19})\.([1-9]\d{0,4})\.([A-Za-z0-9_-]{22})$/;
/**
 * Parses and authenticates a QR payload of THIS society. Returns null for a bad format, another society or a bad mac (the caller answers
 * `404 CREDENTIAL_NOT_RECOGNISED` without detail, and also when `qrVersion` is not the person's current one).
 */
export function parseQr(
  payload: string,
  societyId: number,
): { personType: PersonType; personId: number; qrVersion: number } | null {
  if (typeof payload !== 'string' || payload.length > 120) return null;
  const m = QR.exec(payload);
  if (!m || Number(m[1]) !== societyId) return null;
  const expected = mac16(`SA1|${m[1]}|${m[2]}|${m[3]}|${m[4]}`);
  if (!sameMac(expected, m[5]!)) return null;
  return { personType: m[2] === 'S' ? 'STAFF' : 'HELP', personId: Number(m[3]), qrVersion: Number(m[4]) };
}

// ------------------------------------------------------------------ BR-20-33 rotating self check-in code
export const checkinWindow = (at: Date): number =>
  Math.floor(at.getTime() / 1000 / LIMITS.checkinWindowSeconds);
/** `SAA1.<societyId>.<window>.<mac>` of the window holding `at`. */
export function checkinCode(societyId: number, at: Date): string {
  const w = checkinWindow(at);
  return `SAA1.${societyId}.${w}.${mac16(`SAA1|${societyId}|${w}`)}`;
}
/** 8.23 `expiresAt` = end of the next window (the code stays valid while it is the current or the previous window). */
export const checkinExpiresAt = (at: Date): Date =>
  new Date((checkinWindow(at) + 2) * LIMITS.checkinWindowSeconds * 1000);
const SAA = /^SAA1\.([1-9]\d{0,19})\.(\d{1,12})\.([A-Za-z0-9_-]{22})$/;
/** `'OK'` for the current or previous window; `'EXPIRED'` for an older authentic code; `'INVALID'` otherwise (T20-03). */
export function verifyCheckinCode(
  payload: string,
  societyId: number,
  at: Date,
): 'OK' | 'EXPIRED' | 'INVALID' {
  if (typeof payload !== 'string' || payload.length > 120) return 'INVALID';
  const m = SAA.exec(payload);
  if (!m || Number(m[1]) !== societyId) return 'INVALID';
  if (!sameMac(mac16(`SAA1|${m[1]}|${m[2]}`), m[3]!)) return 'INVALID';
  const w = Number(m[2]);
  const current = checkinWindow(at);
  if (w > current) return 'INVALID';
  return current - w <= 1 ? 'OK' : 'EXPIRED';
}
