import { describe, expect, it } from 'vitest';
import {
  decryptCode,
  encryptCode,
  formatPairingCode,
  isPinStrongEnough,
  maskMobile,
  mobileHash,
  newPairingCode,
  normaliseMobile,
  normalisePairingCode,
  normaliseVehicle,
  passPublicKey,
  signQr,
  verifyQr,
  hashPin,
  verifyPin,
} from '../../../src/modules/gate/gate.crypto';

describe('gate crypto (section 13)', () => {
  it('mobiles and vehicles (BR-17-14, 15, 59; T17-08)', () => {
    expect(normaliseMobile('+91 98123 45678')).toBe('9812345678');
    expect(normaliseMobile('09812345678')).toBe('9812345678');
    expect(normaliseMobile('5812345678')).toBeNull();
    expect(maskMobile('9812345678')).toBe('98XXXXX678');
    expect(normaliseVehicle('MH 12 AB 1234')).toBe('MH12AB1234');
    expect(normaliseVehicle('M-1')).toBeNull();
    expect(mobileHash(1, '9812345678')).toMatch(/^[0-9a-f]{64}$/);
    expect(mobileHash(1, '9812345678')).not.toBe(mobileHash(2, '9812345678'));
  });
  it('code ciphertext round trip', () => {
    const c = encryptCode('482915');
    expect(c.split('.')).toHaveLength(3);
    expect(decryptCode(c)).toBe('482915');
  });
  it('pairing code (BR-17-3)', () => {
    const c = newPairingCode();
    expect(c).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    expect(normalisePairingCode(formatPairingCode(c).toLowerCase())).toBe(c);
    expect(normalisePairingCode('K7PM-2QX0')).toBeNull();
  });
  it('PIN strength (T17-18) and hashing', async () => {
    expect(isPinStrongEnough('1111')).toBe(false);
    expect(isPinStrongEnough('1234')).toBe(false);
    expect(isPinStrongEnough('9876')).toBe(false);
    expect(isPinStrongEnough('2580')).toBe(true);
    const h = await hashPin('2580');
    expect(await verifyPin(h, '2580')).toBe(true);
    expect(await verifyPin(h, '2581')).toBe(false);
  });
  it('signed QR (BR-17-30, T17-11)', () => {
    const token = signQr({ p: 77, s: 12, n: 'nonce1234567890abcdefg', e: 2_000_000_000 });
    expect(verifyQr(token)).toEqual({ p: 77, s: 12, n: 'nonce1234567890abcdefg', e: 2_000_000_000 });
    const [body, sig] = token.split('.');
    const altered = Buffer.from(
      JSON.stringify({ p: 78, s: 12, n: 'nonce1234567890abcdefg', e: 2_000_000_000 }),
    ).toString('base64url');
    expect(verifyQr(`${altered}.${sig}`)).toBeNull();
    expect(verifyQr(`${body}.AAAA`)).toBeNull();
    expect(passPublicKey()).toMatch(/^MCowBQYDK2VwAyEA/);
  });
});
