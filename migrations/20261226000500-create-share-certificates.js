'use strict';
/**
 * Module 23 section 7.5: `share_certificates` (statutory share register, Form J style; permanent). `liveKey` keeps one live certificate per
 * unit (a pending duplicate does not count), `pendingDuplicateKey` one pending duplicate per original. `holdersJson` items carry
 * `registerEntryId` (README D5); `indemnityFileId` / `pdfFileId` have no FK (D3). Adds `fk_mre_cert`. Prefix `sc`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE share_certificates (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        certificateType VARCHAR(10) NOT NULL DEFAULT 'ORIGINAL',
        certificateNo VARCHAR(30) NULL,
        status VARCHAR(18) NOT NULL DEFAULT 'DRAFT',
        holdersJson JSON NOT NULL,
        holderNames VARCHAR(400) NOT NULL,
        sharesCount INT UNSIGNED NOT NULL,
        shareNoFrom INT UNSIGNED NOT NULL,
        shareNoTo INT UNSIGNED NOT NULL,
        faceValuePaise BIGINT NOT NULL,
        totalValuePaise BIGINT NOT NULL,
        paidUpPaise BIGINT NOT NULL,
        issueDate DATE NULL,
        duplicateOfId BIGINT UNSIGNED NULL,
        duplicateReason VARCHAR(10) NULL,
        indemnityFileId BIGINT UNSIGNED NULL,
        previousCertificateId BIGINT UNSIGNED NULL,
        supersededById BIGINT UNSIGNED NULL,
        supersededOn DATE NULL,
        transferredOn DATE NULL,
        endorsementText VARCHAR(500) NULL,
        ownershipTransferId BIGINT UNSIGNED NULL,
        cancelledOn DATE NULL,
        cancelReason VARCHAR(300) NULL,
        approvalRequestId BIGINT UNSIGNED NULL,
        decisionNote VARCHAR(500) NULL,
        pdfStatus VARCHAR(15) NOT NULL DEFAULT 'NOT_APPLICABLE',
        pdfFileId BIGINT UNSIGNED NULL,
        pdfSha256 CHAR(64) NULL,
        verifyCode CHAR(16) NULL,
        liveKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status IN ('DRAFT','PENDING_APPROVAL','ISSUED') AND NOT (certificateType = 'DUPLICATE' AND status IN ('DRAFT','PENDING_APPROVAL')), unitId, NULL)) STORED,
        pendingDuplicateKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(certificateType = 'DUPLICATE' AND status IN ('DRAFT','PENDING_APPROVAL'), duplicateOfId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_sc_number (societyId, certificateNo),
        UNIQUE KEY uq_sc_verify (verifyCode),
        UNIQUE KEY uq_sc_live_unit (societyId, liveKey),
        UNIQUE KEY uq_sc_pending_dup (societyId, pendingDuplicateKey),
        UNIQUE KEY uq_sc_transfer (societyId, ownershipTransferId, certificateType),
        KEY ix_sc_unit (societyId, unitId, status),
        KEY ix_sc_status (societyId, status, issueDate),
        KEY ix_sc_range (societyId, shareNoTo),
        KEY ix_sc_approval (approvalRequestId),
        CONSTRAINT fk_sc_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sc_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sc_duplicate_of FOREIGN KEY (duplicateOfId) REFERENCES share_certificates (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sc_previous FOREIGN KEY (previousCertificateId) REFERENCES share_certificates (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sc_superseded_by FOREIGN KEY (supersededById) REFERENCES share_certificates (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sc_transfer FOREIGN KEY (ownershipTransferId) REFERENCES ownership_transfers (id) ON DELETE SET NULL,
        CONSTRAINT fk_sc_approval FOREIGN KEY (approvalRequestId) REFERENCES approval_requests (id) ON DELETE SET NULL,
        CONSTRAINT fk_sc_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_sc_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_sc_type CHECK (certificateType IN ('ORIGINAL','DUPLICATE','TRANSFER')),
        CONSTRAINT ck_sc_status CHECK (status IN ('DRAFT','PENDING_APPROVAL','ISSUED','TRANSFERRED','SUPERSEDED','CANCELLED')),
        CONSTRAINT ck_sc_holders CHECK (JSON_TYPE(holdersJson) = 'ARRAY' AND JSON_LENGTH(holdersJson) BETWEEN 1 AND 6),
        CONSTRAINT ck_sc_count CHECK (sharesCount BETWEEN 1 AND 1000),
        CONSTRAINT ck_sc_range CHECK (shareNoFrom >= 1 AND shareNoTo - shareNoFrom + 1 = sharesCount),
        CONSTRAINT ck_sc_face CHECK (faceValuePaise >= 100),
        CONSTRAINT ck_sc_total CHECK (totalValuePaise = sharesCount * faceValuePaise),
        CONSTRAINT ck_sc_paid CHECK (paidUpPaise BETWEEN 0 AND totalValuePaise),
        CONSTRAINT ck_sc_dup_reason CHECK (duplicateReason IS NULL OR duplicateReason IN ('LOST','DAMAGED','DEFACED')),
        CONSTRAINT ck_sc_dup CHECK ((certificateType = 'DUPLICATE') = (duplicateOfId IS NOT NULL AND duplicateReason IS NOT NULL)),
        CONSTRAINT ck_sc_issued CHECK (status IN ('DRAFT','PENDING_APPROVAL') OR (certificateNo IS NOT NULL AND issueDate IS NOT NULL)),
        CONSTRAINT ck_sc_cancel CHECK (status <> 'CANCELLED' OR cancelReason IS NOT NULL),
        CONSTRAINT ck_sc_pdf CHECK (pdfStatus IN ('NOT_APPLICABLE','PENDING','READY','FAILED')),
        CONSTRAINT ck_sc_verify CHECK (verifyCode IS NULL OR REGEXP_LIKE(verifyCode, '^[A-Za-z0-9]{16}$', 'c'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await qi.sequelize.query(
      'ALTER TABLE member_register_entries ADD CONSTRAINT fk_mre_cert FOREIGN KEY (shareCertificateId) REFERENCES share_certificates (id) ON DELETE SET NULL',
    );
  },
  async down(qi) {
    await qi.sequelize.query('ALTER TABLE member_register_entries DROP FOREIGN KEY fk_mre_cert');
    await qi.sequelize.query('DROP TABLE IF EXISTS share_certificates');
  },
};
