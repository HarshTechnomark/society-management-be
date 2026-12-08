'use strict';
/**
 * Module 24 (section 7.2): `scheduled_reports`, a report setup delivered by e-mail DAILY / WEEKLY / MONTHLY at a society-local time.
 * `nextRunAt` is UTC and set only while ACTIVE. `lastExportFileId` has no FK: module 01's `files` table is not built (README D3, same as
 * modules 05, 21, 22, 23). Prefix `sched_reports`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE scheduled_reports (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        ownerUserId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(80) NOT NULL,
        savedReportId BIGINT UNSIGNED NULL,
        reportKey VARCHAR(60) NOT NULL,
        paramsJson JSON NOT NULL,
        columnsJson JSON NULL,
        sortBy VARCHAR(40) NULL,
        sortDir VARCHAR(4) NOT NULL DEFAULT 'DESC',
        format VARCHAR(5) NOT NULL,
        frequency VARCHAR(8) NOT NULL,
        dayOfWeek TINYINT UNSIGNED NULL,
        dayOfMonth TINYINT UNSIGNED NULL,
        timeOfDay CHAR(5) NOT NULL,
        recipientsJson JSON NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'ACTIVE',
        pauseReason VARCHAR(20) NULL,
        nextRunAt DATETIME(3) NULL,
        lastRunAt DATETIME(3) NULL,
        lastRunStatus VARCHAR(8) NULL,
        lastRunSkipped SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        lastError VARCHAR(300) NULL,
        consecutiveFailures TINYINT UNSIGNED NOT NULL DEFAULT 0,
        lastExportFileId BIGINT UNSIGNED NULL,
        lastExportExpiresAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_sched_reports_society_name (societyId, name),
        KEY ix_sched_reports_due (status, nextRunAt),
        KEY ix_sched_reports_society (societyId, status),
        KEY ix_sched_reports_owner (ownerUserId),
        KEY ix_sched_reports_saved (savedReportId),
        KEY ix_sched_reports_file (lastExportFileId),
        CONSTRAINT fk_sched_reports_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sched_reports_owner FOREIGN KEY (ownerUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sched_reports_saved FOREIGN KEY (savedReportId) REFERENCES saved_reports (id) ON DELETE SET NULL,
        CONSTRAINT fk_sched_reports_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_sched_reports_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_sched_reports_sort_dir CHECK (sortDir IN ('ASC','DESC')),
        CONSTRAINT ck_sched_reports_format CHECK (format IN ('PDF','XLSX','CSV')),
        CONSTRAINT ck_sched_reports_frequency CHECK (frequency IN ('DAILY','WEEKLY','MONTHLY')),
        CONSTRAINT ck_sched_reports_weekly CHECK ((frequency = 'WEEKLY') = (dayOfWeek IS NOT NULL)),
        CONSTRAINT ck_sched_reports_monthly CHECK ((frequency = 'MONTHLY') = (dayOfMonth IS NOT NULL)),
        CONSTRAINT ck_sched_reports_dow CHECK (dayOfWeek IS NULL OR dayOfWeek BETWEEN 1 AND 7),
        CONSTRAINT ck_sched_reports_dom CHECK (dayOfMonth IS NULL OR dayOfMonth BETWEEN 1 AND 28),
        CONSTRAINT ck_sched_reports_time CHECK (REGEXP_LIKE(timeOfDay, '^([01][0-9]|2[0-3]):[0-5][0-9]$')),
        CONSTRAINT ck_sched_reports_status CHECK (status IN ('ACTIVE','PAUSED','AUTO_PAUSED')),
        CONSTRAINT ck_sched_reports_pause_reason CHECK (pauseReason IS NULL OR pauseReason IN ('MANUAL','SOCIETY_SUSPENDED','PLAN_LOST','OWNER_LOST','FAILURES','NO_RECIPIENTS')),
        CONSTRAINT ck_sched_reports_paused CHECK ((status = 'ACTIVE') = (pauseReason IS NULL)),
        CONSTRAINT ck_sched_reports_next_run CHECK (status = 'ACTIVE' OR nextRunAt IS NULL),
        CONSTRAINT ck_sched_reports_last_status CHECK (lastRunStatus IS NULL OR lastRunStatus IN ('SUCCESS','PARTIAL','FAILED')),
        CONSTRAINT ck_sched_reports_failures CHECK (consecutiveFailures <= 3),
        CONSTRAINT ck_sched_reports_recipients CHECK (JSON_VALID(recipientsJson) AND JSON_TYPE(recipientsJson) = 'ARRAY')
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS scheduled_reports');
  },
};
