'use strict';
/** Module 17 section 7.8: `patrol_rounds`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE patrol_rounds (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        planKey VARCHAR(30) NOT NULL,
        planName VARCHAR(60) NOT NULL,
        scheduledStart DATETIME(3) NOT NULL,
        windowEnd DATETIME(3) NOT NULL,
        ordered TINYINT(1) NOT NULL DEFAULT 0,
        checkpointIds JSON NOT NULL,
        expectedCount SMALLINT UNSIGNED NOT NULL,
        scannedCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        validScanCount SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        status VARCHAR(12) NOT NULL DEFAULT 'SCHEDULED',
        startedAt DATETIME(3) NULL,
        startedByUserId BIGINT UNSIGNED NULL,
        completedAt DATETIME(3) NULL,
        closedAt DATETIME(3) NULL,
        missedCheckpointIds JSON NULL,
        missedAlertSentAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_round_plan_start (societyId, planKey, scheduledStart),
        KEY ix_round_status (societyId, status, windowEnd),
        KEY ix_round_start (societyId, scheduledStart),
        KEY ix_round_close (status, windowEnd),
        CONSTRAINT fk_round_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT ck_round_status CHECK (status IN ('SCHEDULED','IN_PROGRESS','COMPLETED','PARTIAL','MISSED')),
        CONSTRAINT ck_round_window CHECK (windowEnd > scheduledStart),
        CONSTRAINT ck_round_counts CHECK (validScanCount <= scannedCount AND validScanCount <= expectedCount AND expectedCount BETWEEN 1 AND 50)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS patrol_rounds');
  },
};
