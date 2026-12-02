import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomInt,
  sign as edSign,
  timingSafeEqual,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto';
import argon2 from 'argon2';
import { env } from '../../lib/env';
import { AppError } from '../../utils/errors';
import { LIMITS } from './gate.constants';
import type { QrPayload } from './gate.types';

/**
 * Module 17 crypto (section 13, build step 3). Keys come from env `GATE_CODE_KEY` (32 bytes base64: HMAC of mobiles and codes, AES-256-GCM of codes)
 * and `GATE_PASS_SIGNING_KEY` (32-byte Ed25519 seed base64, or a PKCS8 PEM). Both are required in production; development and tests fall back to
 * fixed built-in keys when unset, so no `.env` file has to change (same pattern as `accounts.bank.crypto.ts`). Never log what these functions return.
 */
const DEV_CODE_KEY = createHash('sha256').update('societyapp-dev-gate-code-key').digest();
const DEV_SIGNING_SEED = createHash('sha256').update('societyapp-dev-gate-pass-signing-key').digest();

const rawEnv = (name: 'GATE_CODE_KEY' | 'GATE_PASS_SIGNING_KEY'): string | undefined =>
  (env() as unknown as Record<string, string | undefined>)[name] ?? process.env[name];

function codeKey(): Buffer {
  const raw = rawEnv('GATE_CODE_KEY');
  if (raw) {
    const k = Buffer.from(raw, 'base64');
    if (k.length === 32) return k;
  }
  if (env().NODE_ENV === 'production')
    throw new AppError(500, 'GATE_KEY_UNAVAILABLE', 'The gate code key is not available');
  return DEV_CODE_KEY;
}
const derived = new Map<string, Buffer>();
/** HKDF(GATE_CODE_KEY, info) (BR-17-14, BR-17-29). */
function subKey(info: 'mobile' | 'pass' | 'delivery' | 'enc'): Buffer {
  const base = codeKey();
  const cacheKey = `${base.toString('hex')}:${info}`;
  let k = derived.get(cacheKey);
  if (!k) {
    k = Buffer.from(hkdfSync('sha256', base, Buffer.alloc(0), info, 32));
    derived.set(cacheKey, k);
  }
  return k;
}

// ------------------------------------------------------------------ mobiles and vehicles (BR-17-14, BR-17-15, BR-17-59)
export const MOBILE_RE = /^[6-9]\d{9}$/;
/** Removes spaces, dashes, `+91`, `91` (12 digits) and a leading `0`; returns null when the result is not a valid Indian mobile. */
export function normaliseMobile(input: string | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  let s = String(input).replace(/[\s()-]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (s.length === 12 && s.startsWith('91')) s = s.slice(2);
  else if (s.length === 11 && s.startsWith('0')) s = s.slice(1);
  return MOBILE_RE.test(s) ? s : null;
}
/** `98XXXXX678` (BR-17-59). */
export const maskMobile = (m: string | null | undefined): string | null =>
  m ? `${m.slice(0, 2)}XXXXX${m.slice(-3)}` : null;
/** `XXXXXX0021` (7.12 display hint). */
export const maskLast4 = (last4: string | null | undefined): string | null =>
  last4 ? `XXXXXX${last4}` : null;
export const VEHICLE_RE = /^[A-Z0-9]{4,12}$/;
/** Uppercase, spaces and hyphens removed (BR-17-15); null when invalid. */
export function normaliseVehicle(input: string | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  const s = String(input).toUpperCase().replace(/[\s-]/g, '');
  return VEHICLE_RE.test(s) ? s : null;
}
/** `HMAC-SHA256(HKDF(GATE_CODE_KEY,'mobile'), societyId + ':' + mobile)` lowercase hex (BR-17-14). */
export const mobileHash = (societyId: number, mobile: string): string =>
  createHmac('sha256', subKey('mobile')).update(`${societyId}:${mobile}`).digest('hex');

// ------------------------------------------------------------------ pass and delivery codes (BR-17-29, BR-17-34)
/** Pass code hash: HMAC with info `'pass'` over `societyId:code`. */
export const passCodeHash = (societyId: number, code: string): string =>
  createHmac('sha256', subKey('pass')).update(`${societyId}:${code}`).digest('hex');
/** Delivery code hash: HMAC with info `'delivery'` over `societyId:deliveryId:code` (7.5). */
export const deliveryCodeHash = (societyId: number, deliveryId: number, code: string): string =>
  createHmac('sha256', subKey('delivery')).update(`${societyId}:${deliveryId}:${code}`).digest('hex');
/** Constant-time comparison of two hex hashes. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
/** A random code of `n` digits (leading zeros allowed). */
export const randomDigits = (n: number): string =>
  Array.from({ length: n }, () => String(randomInt(10))).join('');

const b64u = (b: Buffer): string => b.toString('base64url');
/** AES-256-GCM with HKDF(GATE_CODE_KEY,'enc'): `iv.ciphertext.tag` in base64url (7.2 `codeEnc`, 7.5 `collectCodeEnc`). */
export function encryptCode(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', subKey('enc'), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `${b64u(iv)}.${b64u(enc)}.${b64u(c.getAuthTag())}`;
}
export function decryptCode(value: string): string {
  const [iv, ct, tag] = value.split('.');
  if (!iv || ct === undefined || !tag)
    throw new AppError(500, 'GATE_CODE_CORRUPT', 'Stored code is unreadable');
  const d = createDecipheriv('aes-256-gcm', subKey('enc'), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

// ------------------------------------------------------------------ pairing code and device token (BR-17-3, BR-17-4)
export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');
/** 8 characters of the BR-17-3 alphabet. Display it with `formatPairingCode`. */
export const newPairingCode = (): string =>
  Array.from({ length: 8 }, () => LIMITS.pairingAlphabet[randomInt(LIMITS.pairingAlphabet.length)]).join('');
export const formatPairingCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;
/** Uppercased, hyphen removed; null when it is not 8 characters of the alphabet. */
export function normalisePairingCode(input: string): string | null {
  const s = input.toUpperCase().replace(/-/g, '');
  return s.length === 8 && [...s].every(ch => LIMITS.pairingAlphabet.includes(ch)) ? s : null;
}
/** The stored form of a pairing code (SHA-256 of the 8 characters without the hyphen). */
export const pairingCodeHash = (code: string): string => sha256Hex(code);
/** 32 random bytes, base64url (the `sa_gate_device` cookie). Store only `deviceTokenHash(token)`. */
export const newDeviceToken = (): string => randomBytes(LIMITS.deviceTokenBytes).toString('base64url');
export const deviceTokenHash = (token: string): string => sha256Hex(token);

// ------------------------------------------------------------------ guard PIN (BR-17-6)
const PIN_RE = /^\d{4}$/;
/** True when the PIN is 4 digits and not all equal, not consecutive ascending (0123 … 6789) or descending (3210 … 9876). */
export function isPinStrongEnough(pin: string): boolean {
  if (!PIN_RE.test(pin)) return false;
  const d = [...pin].map(Number);
  if (d.every(x => x === d[0])) return false;
  const asc = d.every((x, i) => i === 0 || x === d[i - 1]! + 1);
  const desc = d.every((x, i) => i === 0 || x === d[i - 1]! - 1);
  return !asc && !desc;
}
/** Lighter argon2id than passwords: a PIN check runs under a row lock on a shared tablet (BR-17-7 limits the guesses). */
const PIN_ARGON = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
export const hashPin = (pin: string): Promise<string> => argon2.hash(pin, PIN_ARGON);
export async function verifyPin(hash: string, pin: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, pin);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ signed QR (BR-17-30)
let signing: { priv: KeyObject; pub: KeyObject; pubDerB64: string; source: string } | null = null;
function signingKeys() {
  const raw = rawEnv('GATE_PASS_SIGNING_KEY');
  const source = raw ?? 'dev';
  if (signing && signing.source === source) return signing;
  let priv: KeyObject;
  if (raw && raw.includes('BEGIN')) priv = createPrivateKey(raw);
  else {
    let seed = raw ? Buffer.from(raw, 'base64') : null;
    if (!seed || seed.length !== 32) {
      if (env().NODE_ENV === 'production')
        throw new AppError(500, 'GATE_KEY_UNAVAILABLE', 'The pass signing key is not available');
      seed = DEV_SIGNING_SEED;
    }
    // PKCS8 DER prefix of an Ed25519 private key followed by the 32-byte seed
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }
  const pub = createPublicKey(priv);
  signing = {
    priv,
    pub,
    pubDerB64: (pub.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64'),
    source,
  };
  return signing;
}
/** The SPKI DER public key in base64 (`MCowBQYDK2VwAyEA…`), sent to the console in pairing, heartbeat and bootstrap. */
export const passPublicKey = (): string => signingKeys().pubDerB64;
/** `base64url(JSON {p,s,n,e})` + `.` + base64url Ed25519 signature. */
export function signQr(payload: QrPayload): string {
  const body = Buffer.from(
    JSON.stringify({ p: payload.p, s: payload.s, n: payload.n, e: payload.e }),
  ).toString('base64url');
  const sig = edSign(null, Buffer.from(body), signingKeys().priv).toString('base64url');
  return `${body}.${sig}`;
}
/** Verifies the signature and parses the payload; null on any failure (BR-17-31: unknown and forged look the same). Expiry is checked by the caller. */
export function verifyQr(token: string): QrPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  try {
    if (!edVerify(null, Buffer.from(body), signingKeys().pub, Buffer.from(sig, 'base64url'))) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!Number.isInteger(p.p) || !Number.isInteger(p.s) || typeof p.n !== 'string' || !Number.isInteger(p.e))
      return null;
    return { p: p.p as number, s: p.s as number, n: p.n, e: p.e as number };
  } catch {
    return null;
  }
}
/** 16 random bytes base64url = 22 characters (7.2 `qrNonce`). */
export const newQrNonce = (): string => randomBytes(16).toString('base64url');

// ------------------------------------------------------------------ offline bootstrap (8.12.1)
/** Random per device per day: HMAC of `deviceId:date` so it is stable for the day without being stored. */
export const offlineSalt = (deviceId: number, isoDate: string): string =>
  createHmac('sha256', subKey('enc')).update(`offline:${deviceId}:${isoDate}`).digest('base64url');
export const offlineHash = (salt: string, value: string): string => sha256Hex(`${salt}:${value}`);

// ------------------------------------------------------------------ patrol checkpoints (7.7)
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** 16 random alphanumerics (`^[A-Za-z0-9]{16}$`). */
export const newScanToken = (): string =>
  Array.from({ length: 16 }, () => ALNUM[randomInt(ALNUM.length)]).join('');
