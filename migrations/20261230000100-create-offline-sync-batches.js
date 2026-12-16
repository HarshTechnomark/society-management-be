'use strict';
/**
 * Module 27 section 7.1 (migration `27-01`): `offline_sync_batches`, one row per distinct batch of offline gate events received from a paired
 * device. Written by the batch service only; ids, types, statuses and codes, never payloads. Hard-deleted after 90 days by
 * `gate:sync-batch-purge` (no `version`, no `deletedAt`). Runs after module 17's `guard_devices`. Prefix `osb`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE offline_sync_batches (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        deviceId BIGINT UNSIGNED NOT NULL,
        clientBatchId CHAR(36) NOT NULL,
        requestHash CHAR(64) NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'PROCESSING',
        attemptCount TINYINT UNSIGNED NOT NULL DEFAULT 1,
        schemaVersion TINYINT UNSIGNED NOT NULL DEFAULT 1,
        appVersion VARCHAR(20) NOT NULL,
        recoveredFromQuarantine TINYINT(1) NOT NULL DEFAULT 0,
        eventCount SMALLINT UNSIGNED NOT NULL,
        appliedCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        duplicateCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        conflictCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        rejectedCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        firstSeq INT UNSIGNED NOT NULL,
        lastSeq INT UNSIGNED NOT NULL,
        oldestEventAt DATETIME(3) NOT NULL,
        newestEventAt DATETIME(3) NOT NULL,
        deviceSentAt DATETIME(3) NOT NULL,
        clockOffsetMs INT NOT NULL DEFAULT 0,
        receivedAt DATETIME(3) NOT NULL,
        processingStartedAt DATETIME(3) NULL,
        completedAt DATETIME(3) NULL,
        resultSummary JSON NULL,
        createdBy BIGINT UNSIGNED NOT NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_osb_client_batch (societyId, clientBatchId),
        KEY ix_osb_device (deviceId, receivedAt),
        KEY ix_osb_status (societyId, status, receivedAt),
        KEY ix_osb_received (receivedAt),
        KEY ix_osb_user (createdBy),
        CONSTRAINT fk_osb_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_osb_device FOREIGN KEY (deviceId) REFERENCES guard_devices (id) ON DELETE RESTRICT,
        CONSTRAINT fk_osb_user FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT ck_osb_status CHECK (status IN ('PROCESSING','COMPLETED','PARTIAL','FAILED')),
        CONSTRAINT ck_osb_attempts CHECK (attemptCount BETWEEN 1 AND 255),
        CONSTRAINT ck_osb_event_count CHECK (eventCount BETWEEN 1 AND 50),
        CONSTRAINT ck_osb_seq CHECK (lastSeq >= firstSeq),
        CONSTRAINT ck_osb_times CHECK (newestEventAt >= oldestEventAt),
        CONSTRAINT ck_osb_counts CHECK (appliedCount + duplicateCount + conflictCount + rejectedCount <= eventCount),
        CONSTRAINT ck_osb_done CHECK ((status = 'PROCESSING') = (completedAt IS NULL)),
        CONSTRAINT ck_osb_complete CHECK (status NOT IN ('COMPLETED','PARTIAL') OR appliedCount + duplicateCount + conflictCount + rejectedCount = eventCount),
        CONSTRAINT ck_osb_partial CHECK (status <> 'PARTIAL' OR (rejectedCount >= 1 AND rejectedCount < eventCount)),
        CONSTRAINT ck_osb_offset CHECK (clockOffsetMs BETWEEN -86400000 AND 86400000)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS offline_sync_batches');
  },
};
