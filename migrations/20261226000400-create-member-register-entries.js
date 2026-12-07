'use strict';
/**
 * Module 23 section 7.4: `member_register_entries` (statutory register of members, Form I style). Never deleted (permanent; the purge
 * handler keeps it, BR-23-73). `shareCertificateId` gets its FK in `…000500`. Prefix `mre`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE member_register_entries (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        registerNo INT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        residentId BIGINT UNSIGNED NOT NULL,
        memberClass VARCHAR(10) NOT NULL,
        memberName VARCHAR(150) NOT NULL,
        fatherOrSpouseName VARCHAR(150) NULL,
        address VARCHAR(300) NOT NULL,
        occupation VARCHAR(100) NULL,
        admissionDate DATE NOT NULL,
        entryDate DATE NOT NULL,
        admissionResolutionNo VARCHAR(40) NULL,
        entranceFeePaise BIGINT NOT NULL DEFAULT 0,
        shareCertificateId BIGINT UNSIGNED NULL,
        sharesHeld INT UNSIGNED NOT NULL DEFAULT 0,
        shareNoFrom INT UNSIGNED NULL,
        shareNoTo INT UNSIGNED NULL,
        amountPaidPaise BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
        ceasedOn DATE NULL,
        cessationReason VARCHAR(15) NULL,
        sourceType VARCHAR(12) NOT NULL DEFAULT 'MANUAL',
        ownershipTransferId BIGINT UNSIGNED NULL,
        notes VARCHAR(500) NULL,
        activeKey TINYINT UNSIGNED GENERATED ALWAYS AS (IF(status = 'ACTIVE', 1, NULL)) STORED,
        activeOrdinaryKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status = 'ACTIVE' AND memberClass = 'ORDINARY', unitId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_mre_no (societyId, registerNo),
        UNIQUE KEY uq_mre_one_ordinary (societyId, activeOrdinaryKey),
        UNIQUE KEY uq_mre_active_member (societyId, unitId, residentId, activeKey),
        KEY ix_mre_unit (societyId, unitId, status),
        KEY ix_mre_resident (societyId, residentId, status),
        KEY ix_mre_transfer (societyId, ownershipTransferId),
        KEY ix_mre_status (societyId, status, admissionDate),
        KEY ix_mre_cert (shareCertificateId),
        CONSTRAINT fk_mre_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_mre_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_mre_resident FOREIGN KEY (residentId) REFERENCES residents (id) ON DELETE RESTRICT,
        CONSTRAINT fk_mre_transfer FOREIGN KEY (ownershipTransferId) REFERENCES ownership_transfers (id) ON DELETE SET NULL,
        CONSTRAINT fk_mre_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_mre_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_mre_class CHECK (memberClass IN ('ORDINARY','JOINT','NOMINAL')),
        CONSTRAINT ck_mre_status CHECK (status IN ('ACTIVE','CEASED')),
        CONSTRAINT ck_mre_source CHECK (sourceType IN ('MANUAL','IMPORT','TRANSFER')),
        CONSTRAINT ck_mre_reason CHECK (cessationReason IS NULL OR cessationReason IN ('SOLD','TRANSFERRED','DECEASED','RESIGNED','EXPELLED','DISQUALIFIED','CORRECTION','OTHER')),
        CONSTRAINT ck_mre_no CHECK (registerNo >= 1),
        CONSTRAINT ck_mre_dates CHECK (entryDate >= admissionDate),
        CONSTRAINT ck_mre_cease CHECK ((status = 'CEASED') = (ceasedOn IS NOT NULL AND cessationReason IS NOT NULL)),
        CONSTRAINT ck_mre_cease_date CHECK (ceasedOn IS NULL OR ceasedOn >= admissionDate),
        CONSTRAINT ck_mre_shares CHECK ((shareNoFrom IS NULL AND shareNoTo IS NULL) OR (shareNoFrom IS NOT NULL AND shareNoTo IS NOT NULL AND shareNoFrom >= 1 AND shareNoTo - shareNoFrom + 1 = sharesHeld)),
        CONSTRAINT ck_mre_shares_class CHECK (memberClass = 'ORDINARY' OR (sharesHeld = 0 AND shareNoFrom IS NULL)),
        CONSTRAINT ck_mre_money CHECK (entranceFeePaise >= 0 AND amountPaidPaise >= 0)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS member_register_entries');
  },
};
