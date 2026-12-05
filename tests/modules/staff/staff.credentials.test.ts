import { describe, expect, it } from 'vitest';
import {
  HELP_PASSCODE,
  STAFF_PASSCODE,
  checkinCode,
  checkinExpiresAt,
  checkinWindow,
  decryptPasscode,
  drawPasscode,
  encryptPasscode,
  isPasscode,
  parseQr,
  passcodeLookup,
  passcodeOwner,
  qrPayload,
  sealPasscode,
  verifyCheckinCode,
} from '../../../src/modules/staff/staff.credentials';

describe('module 20 credentials (BR-20-21, BR-20-22, BR-20-33)', () => {
  it('T20-01 passcodes: staff ^[1-4]\\d{5}$, help ^[5-9]\\d{5}$ over 10,000 draws each', () => {
    for (let i = 0; i < 10_000; i++) {
      const s = drawPasscode('STAFF');
      const h = drawPasscode('HELP');
      expect(s).toMatch(STAFF_PASSCODE);
      expect(h).toMatch(HELP_PASSCODE);
    }
    // bounds of the random range
    expect(drawPasscode('STAFF', min => min)).toBe('100000');
    expect(drawPasscode('STAFF', (_m, max) => max - 1)).toBe('499999');
    expect(drawPasscode('HELP', min => min)).toBe('500000');
    expect(drawPasscode('HELP', (_m, max) => max - 1)).toBe('999999');
    expect(passcodeOwner('123456')).toBe('STAFF');
    expect(passcodeOwner('583104')).toBe('HELP');
    expect(passcodeOwner('012345')).toBeNull();
    expect(isPasscode('123456')).toBe(true);
    expect(isPasscode('12345')).toBe(false);
  });

  it('passcode lookup is deterministic, 64 hex and bound to the society', () => {
    const a = passcodeLookup(1, '583104');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(passcodeLookup(1, '583104')).toBe(a);
    expect(passcodeLookup(2, '583104')).not.toBe(a);
    expect(passcodeLookup(1, '583105')).not.toBe(a);
  });

  it('AES-256-GCM round trip; another society cannot decrypt', () => {
    const blob = encryptPasscode(7, '583104');
    expect(blob.length).toBeLessThanOrEqual(64);
    expect(decryptPasscode(7, blob)).toBe('583104');
    expect(encryptPasscode(7, '583104').equals(blob)).toBe(false); // fresh iv
    expect(() => decryptPasscode(8, blob)).toThrow();
    const sealed = sealPasscode(7, '123456');
    expect(sealed.passcodeLookup).toBe(passcodeLookup(7, '123456'));
    expect(decryptPasscode(7, sealed.passcodeEnc)).toBe('123456');
  });

  it('T20-02 QR: correct payload resolves; wrong mac, society or tamper → null; version is returned for the caller', () => {
    const p = qrPayload(1, 'HELP', 701, 2);
    expect(p).toMatch(/^SA1\.1\.H\.701\.2\.[A-Za-z0-9_-]{22}$/);
    expect(parseQr(p, 1)).toEqual({ personType: 'HELP', personId: 701, qrVersion: 2 });
    expect(parseQr(qrPayload(1, 'STAFF', 301, 1), 1)).toEqual({
      personType: 'STAFF',
      personId: 301,
      qrVersion: 1,
    });
    // other society
    expect(parseQr(p, 2)).toBeNull();
    expect(parseQr(qrPayload(2, 'HELP', 701, 2), 1)).toBeNull();
    // bad mac
    const mac = p.split('.')[5]!;
    const badMac = mac.startsWith('A') ? `B${mac.slice(1)}` : `A${mac.slice(1)}`;
    expect(parseQr(p.replace(mac, badMac), 1)).toBeNull();
    // tampered person id / type / version
    expect(parseQr(p.replace('.701.', '.702.'), 1)).toBeNull();
    expect(parseQr(p.replace('.H.', '.S.'), 1)).toBeNull();
    expect(parseQr(p.replace('.2.', '.3.'), 1)).toBeNull();
    // old version: authentic but older; parseQr returns it so the caller answers CREDENTIAL_NOT_RECOGNISED
    const old = parseQr(qrPayload(1, 'HELP', 701, 1), 1);
    expect(old?.qrVersion).toBe(1);
    expect(old?.qrVersion).not.toBe(2);
    // format
    expect(parseQr('garbage', 1)).toBeNull();
    expect(parseQr(`${p}x`.repeat(5), 1)).toBeNull();
  });

  it('T20-03 check-in code: windows w and w−1 OK, w−2 EXPIRED; future, bad mac, other society INVALID', () => {
    const at = new Date('2026-11-02T04:00:30.000Z');
    const w = checkinWindow(at);
    const code = checkinCode(1, at);
    expect(code).toMatch(new RegExp(`^SAA1\\.1\\.${w}\\.[A-Za-z0-9_-]{22}$`));
    expect(verifyCheckinCode(code, 1, at)).toBe('OK');
    expect(verifyCheckinCode(code, 1, new Date(at.getTime() + 60_000))).toBe('OK');
    expect(verifyCheckinCode(code, 1, new Date(at.getTime() + 120_000))).toBe('EXPIRED');
    expect(verifyCheckinCode(code, 1, new Date(at.getTime() + 86_400_000))).toBe('EXPIRED');
    expect(verifyCheckinCode(code, 1, new Date(at.getTime() - 60_000))).toBe('INVALID'); // future window
    expect(verifyCheckinCode(code, 2, at)).toBe('INVALID');
    expect(verifyCheckinCode(checkinCode(2, at), 1, at)).toBe('INVALID');
    const mac = code.split('.')[3]!;
    expect(
      verifyCheckinCode(
        code.replace(mac, mac.startsWith('A') ? `B${mac.slice(1)}` : `A${mac.slice(1)}`),
        1,
        at,
      ),
    ).toBe('INVALID');
    expect(verifyCheckinCode(code.replace(`.${w}.`, `.${w - 1}.`), 1, at)).toBe('INVALID'); // window tampered
    expect(verifyCheckinCode('SAA1.1.x.y', 1, at)).toBe('INVALID');
  });

  it('checkinExpiresAt is the end of the next window', () => {
    const at = new Date('2026-11-02T04:00:30.000Z');
    expect(checkinExpiresAt(at).toISOString()).toBe('2026-11-02T04:02:00.000Z');
  });
});
