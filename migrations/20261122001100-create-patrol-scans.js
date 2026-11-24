'use strict';
/** Module 17 section 7.9: `patrol_scans`. Photo columns have no foreign key: the `files` table belongs to module 01 (same as `users.photoFileId`). */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE patrol_scans (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        roundId BIGINT UNSIGNED NOT NULL,
        checkpointId BIGINT UNSIGNED NOT NULL,
        guardUserId BIGINT UNSIGNED NOT NULL,
        guardDeviceId BIGINT UNSIGNED NULL,
        method VARCHAR(6) NOT NULL,
        scannedAt DATETIME(3) NOT NULL,
        receivedAt DATETIME(3) NOT NULL,
        latitude DECIMAL(9,6) NULL,
        longitude DECIMAL(9,6) NULL,
        accuracyMeters SMALLINT UNSIGNED NULL,
        distanceMeters INT UNSIGNED NULL,
        isValid TINYINT(1) NOT NULL,
        invalidReason VARCHAR(16) NULL,
        observation VARCHAR(20) NOT NULL DEFAULT 'ALL_OK',
        note VARCHAR(300) NULL,
        photoFileId BIGINT UNSIGNED NULL,
        incidentId BIGINT UNSIGNED NULL,
        clientEventId CHAR(36) NULL,
        createdAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_scan_round_cp (roundId, checkpointId),
        UNIQUE KEY uq_scan_client_event (societyId, clientEventId),
        KEY ix_scan_cp (checkpointId, scannedAt),
        KEY ix_scan_guard (societyId, guardUserId, scannedAt),
        KEY ix_scan_guard_fk (guardUserId),
        KEY ix_scan_device (guardDeviceId),
        KEY ix_scan_incident (incidentId),
        CONSTRAINT fk_scan_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_scan_round FOREIGN KEY (roundId) REFERENCES patrol_rounds (id) ON DELETE RESTRICT,
        CONSTRAINT fk_scan_checkpoint FOREIGN KEY (checkpointId) REFERENCES patrol_checkpoints (id) ON DELETE RESTRICT,
        CONSTRAINT fk_scan_guard FOREIGN KEY (guardUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_scan_device FOREIGN KEY (guardDeviceId) REFERENCES guard_devices (id) ON DELETE RESTRICT,
        CONSTRAINT fk_scan_incident FOREIGN KEY (incidentId) REFERENCES security_incidents (id) ON DELETE SET NULL,
        CONSTRAINT ck_scan_method CHECK (method IN ('QR','NFC')),
        CONSTRAINT ck_scan_invalid CHECK (invalidReason IS NULL OR invalidReason IN ('OUT_OF_WINDOW','TOO_FAR','LOW_ACCURACY','CLOCK_SKEW')),
        CONSTRAINT ck_scan_observation CHECK (observation IN ('ALL_OK','LIGHT_NOT_WORKING','DOOR_OPEN','WATER_LEAK','SUSPICIOUS_PERSON','FIRE_HAZARD','OTHER'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS patrol_scans');
  },
};
