'use strict';
/** Module 17 section 7.3: `guard_devices`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE guard_devices (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(60) NOT NULL,
        deviceType VARCHAR(10) NOT NULL DEFAULT 'TABLET',
        gateNodeId BIGINT UNSIGNED NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'PENDING_PAIRING',
        pairingCodeHash CHAR(64) NULL,
        pairingCodeExpiresAt DATETIME(3) NULL,
        deviceTokenHash CHAR(64) NULL,
        pairedAt DATETIME(3) NULL,
        pairedFromIp VARCHAR(45) NULL,
        userAgent VARCHAR(255) NULL,
        appVersion VARCHAR(20) NULL,
        lastSeenAt DATETIME(3) NULL,
        lastIp VARCHAR(45) NULL,
        pendingQueueSize INT UNSIGNED NOT NULL DEFAULT 0,
        offlineAlertedAt DATETIME(3) NULL,
        guardPins JSON NOT NULL DEFAULT (JSON_ARRAY()),
        revokedAt DATETIME(3) NULL,
        revokedBy BIGINT UNSIGNED NULL,
        revokeReason VARCHAR(300) NULL,
        activeNameKey VARCHAR(60) GENERATED ALWAYS AS (IF(status <> 'REVOKED', name, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_guard_devices_name (societyId, activeNameKey),
        UNIQUE KEY uq_guard_devices_token (deviceTokenHash),
        UNIQUE KEY uq_guard_devices_pairing (pairingCodeHash),
        KEY ix_guard_devices_status (societyId, status),
        KEY ix_guard_devices_gate (gateNodeId),
        CONSTRAINT fk_guard_devices_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_guard_devices_gate FOREIGN KEY (gateNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT ck_guard_devices_type CHECK (deviceType IN ('TABLET','PHONE')),
        CONSTRAINT ck_guard_devices_status CHECK (status IN ('PENDING_PAIRING','ACTIVE','REVOKED')),
        CONSTRAINT ck_guard_devices_pins CHECK (JSON_TYPE(guardPins) = 'ARRAY' AND JSON_LENGTH(guardPins) <= 50)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS guard_devices');
  },
};
