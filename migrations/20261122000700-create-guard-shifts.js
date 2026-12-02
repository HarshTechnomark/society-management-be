'use strict';
/** Module 17 section 7.6: `guard_shifts`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE guard_shifts (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        guardUserId BIGINT UNSIGNED NOT NULL,
        gateNodeId BIGINT UNSIGNED NULL,
        plannedStart DATETIME(3) NULL,
        plannedEnd DATETIME(3) NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'SCHEDULED',
        startedAt DATETIME(3) NULL,
        startDeviceId BIGINT UNSIGNED NULL,
        sessionId BIGINT UNSIGNED NULL,
        endedAt DATETIME(3) NULL,
        endReason VARCHAR(10) NULL,
        handoverNote VARCHAR(1000) NULL,
        handoverChecklist JSON NULL,
        handoverSnapshot JSON NULL,
        handoverToUserId BIGINT UNSIGNED NULL,
        handoverAcknowledgedAt DATETIME(3) NULL,
        handoverAcknowledgedBy BIGINT UNSIGNED NULL,
        cancelReason VARCHAR(200) NULL,
        onDutyKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status = 'ON_DUTY', guardUserId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_shift_on_duty (societyId, onDutyKey),
        KEY ix_shift_planned (societyId, plannedStart),
        KEY ix_shift_guard (societyId, guardUserId, plannedStart),
        KEY ix_shift_status (status, plannedStart),
        KEY ix_shift_guard_fk (guardUserId),
        KEY ix_shift_gate (gateNodeId),
        KEY ix_shift_device (startDeviceId),
        KEY ix_shift_session (sessionId),
        KEY ix_shift_handover_to (handoverToUserId),
        CONSTRAINT fk_shift_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_shift_guard FOREIGN KEY (guardUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_shift_gate FOREIGN KEY (gateNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_shift_device FOREIGN KEY (startDeviceId) REFERENCES guard_devices (id) ON DELETE RESTRICT,
        CONSTRAINT fk_shift_session FOREIGN KEY (sessionId) REFERENCES sessions (id) ON DELETE SET NULL,
        CONSTRAINT fk_shift_handover_to FOREIGN KEY (handoverToUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT ck_shift_status CHECK (status IN ('SCHEDULED','ON_DUTY','ENDED','MISSED','CANCELLED')),
        CONSTRAINT ck_shift_end_reason CHECK (endReason IS NULL OR endReason IN ('HANDOVER','LOGOUT','TIMEOUT','ADMIN','TAKEOVER','REVOKED')),
        CONSTRAINT ck_shift_plan CHECK ((plannedStart IS NULL) = (plannedEnd IS NULL) AND (plannedEnd IS NULL OR plannedEnd > plannedStart))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS guard_shifts');
  },
};
