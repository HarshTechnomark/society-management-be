'use strict';
/**
 * Module 27 fix (spec 27 BR-27-48, module 17 bootstrap `mobileHashOffline`): `blacklist_entries.mobileEnc`, the normalised mobile encrypted with
 * module 17's `encryptCode` (AES-256-GCM, `iv.ciphertext.tag`). The bootstrap needs the plain number to build the per-day salted
 * `SHA-256(offlineSalt + ':' + mobile)`, and `mobileHash` is one-way. Written on create, cleared when the entry is removed; never exported,
 * logged or returned. Existing rows stay NULL (their number cannot be recovered from the hash): the bootstrap keeps the earlier fallback
 * (the plain mobile of a visitor with the same `mobileHash`) for them.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(
      'ALTER TABLE blacklist_entries ADD COLUMN mobileEnc VARCHAR(120) NULL AFTER mobileLast4',
    );
  },
  async down(qi) {
    await qi.sequelize.query('ALTER TABLE blacklist_entries DROP COLUMN mobileEnc');
  },
};
