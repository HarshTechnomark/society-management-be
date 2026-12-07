'use strict';
/**
 * Module 23 section 7.6: `nominations` (nominee sets of a register entry; permanent). No `version`: rows change only by status transitions in
 * transactions that lock the member entry first. `formFileId` has no FK (D3). Prefix `nom`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE nominations (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        memberEntryId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        setNo SMALLINT UNSIGNED NOT NULL,
        seqNo TINYINT UNSIGNED NOT NULL,
        nomineeName VARCHAR(150) NOT NULL,
        relationship VARCHAR(10) NOT NULL,
        nomineeDateOfBirth DATE NULL,
        nomineeAddress VARCHAR(300) NOT NULL,
        nomineeMobile CHAR(10) NULL,
        sharePercent DECIMAL(7,4) NOT NULL,
        guardianName VARCHAR(150) NULL,
        nominationDate DATE NOT NULL,
        witnessName VARCHAR(150) NULL,
        formFileId BIGINT UNSIGNED NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
        revokedOn DATE NULL,
        revokeReason VARCHAR(300) NULL,
        effectedOn DATE NULL,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_nom_set_seq (memberEntryId, setNo, seqNo),
        KEY ix_nom_entry (societyId, memberEntryId, status),
        KEY ix_nom_unit (societyId, unitId, status),
        CONSTRAINT fk_nom_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_nom_entry FOREIGN KEY (memberEntryId) REFERENCES member_register_entries (id) ON DELETE RESTRICT,
        CONSTRAINT fk_nom_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_nom_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_nom_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_nom_relationship CHECK (relationship IN ('SPOUSE','SON','DAUGHTER','FATHER','MOTHER','BROTHER','SISTER','OTHER')),
        CONSTRAINT ck_nom_status CHECK (status IN ('ACTIVE','SUPERSEDED','REVOKED','EFFECTED')),
        CONSTRAINT ck_nom_seq CHECK (seqNo BETWEEN 1 AND 3 AND setNo >= 1),
        CONSTRAINT ck_nom_percent CHECK (sharePercent BETWEEN 0.0100 AND 100.0000),
        CONSTRAINT ck_nom_mobile CHECK (nomineeMobile IS NULL OR REGEXP_LIKE(nomineeMobile, '^[6-9][0-9]{9}$')),
        CONSTRAINT ck_nom_revoked CHECK (status <> 'REVOKED' OR (revokedOn IS NOT NULL AND revokeReason IS NOT NULL)),
        CONSTRAINT ck_nom_effected CHECK (status <> 'EFFECTED' OR effectedOn IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS nominations');
  },
};
