'use strict';
/**
 * Module 23 section 7.3: `document_versions` (append-only; only `purgedAt` changes). `fileId` has no FK: the module 01 `files` table is not
 * built (README D3). Adds `fk_documents_current` now that the table exists. Prefix `dv`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE document_versions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        documentId BIGINT UNSIGNED NOT NULL,
        versionNo INT UNSIGNED NOT NULL,
        fileId BIGINT UNSIGNED NOT NULL,
        fileName VARCHAR(200) NOT NULL,
        mimeType VARCHAR(100) NOT NULL,
        sizeBytes INT UNSIGNED NOT NULL,
        sha256 CHAR(64) NULL,
        changeNote VARCHAR(300) NULL,
        restoredFromVersionNo INT UNSIGNED NULL,
        purgedAt DATETIME(3) NULL,
        createdBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_dv_doc_version (documentId, versionNo),
        KEY ix_dv_file (fileId),
        KEY ix_dv_society (societyId, createdAt),
        CONSTRAINT fk_dv_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_dv_document FOREIGN KEY (documentId) REFERENCES documents (id) ON DELETE RESTRICT,
        CONSTRAINT fk_dv_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_dv_no CHECK (versionNo BETWEEN 1 AND 50),
        CONSTRAINT ck_dv_restored CHECK (restoredFromVersionNo IS NULL OR restoredFromVersionNo < versionNo),
        CONSTRAINT ck_dv_sha CHECK (sha256 IS NULL OR REGEXP_LIKE(sha256, '^[0-9a-f]{64}$', 'c'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await qi.sequelize.query(
      'ALTER TABLE documents ADD CONSTRAINT fk_documents_current FOREIGN KEY (currentVersionId) REFERENCES document_versions (id) ON DELETE RESTRICT',
    );
  },
  async down(qi) {
    await qi.sequelize.query('ALTER TABLE documents DROP FOREIGN KEY fk_documents_current');
    await qi.sequelize.query('DROP TABLE IF EXISTS document_versions');
  },
};
