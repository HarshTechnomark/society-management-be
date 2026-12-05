'use strict';
/**
 * Module 20 section 7.6: `staff_verifications` (police verification and other papers of staff and help). Not paranoid; replaced records stay
 * as history (`isCurrent = 0`). `currentStaffKey` / `currentHelpKey` back BR-20-45 (one current record per person and type).
 * Deviation: `documentFileId` and `backFileId` have no FK (module 01 keeps files outside MySQL, as modules 17 to 19).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE staff_verifications (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        personType VARCHAR(6) NOT NULL,
        staffId BIGINT UNSIGNED NULL,
        domesticHelpId BIGINT UNSIGNED NULL,
        verificationType VARCHAR(16) NOT NULL,
        idDocumentType VARCHAR(16) NULL,
        idLast4 CHAR(4) NULL,
        title VARCHAR(80) NULL,
        status VARCHAR(10) NOT NULL,
        policeStation VARCHAR(120) NULL,
        referenceNo VARCHAR(60) NULL,
        submittedOn DATE NOT NULL,
        verifiedOn DATE NULL,
        expiresOn DATE NULL,
        documentFileId BIGINT UNSIGNED NULL,
        backFileId BIGINT UNSIGNED NULL,
        rejectionReason VARCHAR(300) NULL,
        verifiedBy BIGINT UNSIGNED NULL,
        submittedVia VARCHAR(10) NOT NULL DEFAULT 'ADMIN',
        isCurrent TINYINT(1) NOT NULL DEFAULT 1,
        lastReminderDays SMALLINT NULL,
        currentStaffKey VARCHAR(16) GENERATED ALWAYS AS (CASE WHEN isCurrent = 1 AND personType = 'STAFF' THEN verificationType END) STORED,
        currentHelpKey VARCHAR(16) GENERATED ALWAYS AS (CASE WHEN isCurrent = 1 AND personType = 'HELP' THEN verificationType END) STORED,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_staff_ver_current_staff (staffId, currentStaffKey),
        UNIQUE KEY uq_staff_ver_current_help (domesticHelpId, currentHelpKey),
        KEY ix_staff_ver_expiry (societyId, status, isCurrent, expiresOn),
        KEY ix_staff_ver_person (societyId, personType, staffId, domesticHelpId),
        KEY ix_staff_ver_document (documentFileId),
        KEY ix_staff_ver_back (backFileId),
        KEY ix_staff_ver_verified_by (verifiedBy),
        KEY ix_staff_ver_created_by (createdBy),
        KEY ix_staff_ver_updated_by (updatedBy),
        CONSTRAINT fk_sv_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sv_staff FOREIGN KEY (staffId) REFERENCES society_staff (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sv_help FOREIGN KEY (domesticHelpId) REFERENCES domestic_helps (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sv_verified_by FOREIGN KEY (verifiedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_sv_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_sv_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_sv_person_type CHECK (personType IN ('STAFF','HELP')),
        CONSTRAINT ck_sv_person CHECK ((personType = 'STAFF' AND staffId IS NOT NULL AND domesticHelpId IS NULL)
          OR (personType = 'HELP' AND domesticHelpId IS NOT NULL AND staffId IS NULL)),
        CONSTRAINT ck_sv_type CHECK (verificationType IN ('POLICE','ID_PROOF','ADDRESS_PROOF','MEDICAL_FITNESS','AGENCY_LICENCE','OTHER')),
        CONSTRAINT ck_sv_id_doc CHECK (idDocumentType IS NULL OR (idDocumentType IN ('AADHAAR','PAN','VOTER_ID','DRIVING_LICENCE','PASSPORT','OTHER')
          AND verificationType IN ('ID_PROOF','ADDRESS_PROOF'))),
        CONSTRAINT ck_sv_id_last4 CHECK (idLast4 IS NULL OR (REGEXP_LIKE(idLast4, '^[A-Z0-9]{4}$', 'c')
          AND (idDocumentType IS NULL OR idDocumentType <> 'AADHAAR' OR REGEXP_LIKE(idLast4, '^[0-9]{4}$')))),
        CONSTRAINT ck_sv_title CHECK (verificationType <> 'OTHER' OR title IS NOT NULL),
        CONSTRAINT ck_sv_status CHECK (status IN ('SUBMITTED','VERIFIED','REJECTED','EXPIRED')),
        CONSTRAINT ck_sv_verified CHECK (status NOT IN ('VERIFIED','EXPIRED') OR verifiedOn IS NOT NULL),
        CONSTRAINT ck_sv_rejected CHECK (status <> 'REJECTED' OR rejectionReason IS NOT NULL),
        CONSTRAINT ck_sv_dates CHECK (expiresOn IS NULL OR verifiedOn IS NULL OR expiresOn > verifiedOn),
        CONSTRAINT ck_sv_submitted_via CHECK (submittedVia IN ('ADMIN','RESIDENT'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS staff_verifications');
  },
};
