'use strict';
/**
 * Module 23 (README D2): `document_jobs`, the status rows of the handover / audit packs (8.4, BR-23-16) and the register exports (8.6,
 * BR-23-36). `runningPackKey` allows one QUEUED or RUNNING pack per society (`409 PACK_ALREADY_RUNNING`). `fileId` has no FK (D3).
 * Prefix `dj`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE document_jobs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        kind VARCHAR(16) NOT NULL,
        params JSON NOT NULL,
        status VARCHAR(8) NOT NULL DEFAULT 'QUEUED',
        fileId BIGINT UNSIGNED NULL,
        documentCount INT UNSIGNED NULL,
        errorCode VARCHAR(40) NULL,
        requestedBy BIGINT UNSIGNED NULL,
        startedAt DATETIME(3) NULL,
        completedAt DATETIME(3) NULL,
        expiresAt DATETIME(3) NULL,
        runningPackKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(kind IN ('HANDOVER_PACK','AUDIT_PACK') AND status IN ('QUEUED','RUNNING'), societyId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_dj_running_pack (runningPackKey),
        KEY ix_dj_society (societyId, kind, createdAt),
        KEY ix_dj_requested_by (requestedBy, createdAt),
        CONSTRAINT fk_dj_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_dj_requested_by FOREIGN KEY (requestedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_dj_kind CHECK (kind IN ('HANDOVER_PACK','AUDIT_PACK','REGISTER_EXPORT')),
        CONSTRAINT ck_dj_status CHECK (status IN ('QUEUED','RUNNING','READY','FAILED')),
        CONSTRAINT ck_dj_ready CHECK (status <> 'READY' OR fileId IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS document_jobs');
  },
};
