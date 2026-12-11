'use strict';
/**
 * Module 25 (section 7.1): `resident_preferences`, one row per user (user-level, no societyId), created lazily by
 * `GET|PATCH /me/preferences`. Removed by `residentApp.onUserAnonymised` (users are never deleted, so no cascade).
 * `dataExportFileId` has no FK: the module 01 files service is still the placeholder store (no `files` table yet, README D8).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE resident_preferences (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        userId BIGINT UNSIGNED NOT NULL,
        language VARCHAR(10) NULL,
        themeMode VARCHAR(10) NOT NULL DEFAULT 'SYSTEM',
        textSize VARCHAR(10) NOT NULL DEFAULT 'NORMAL',
        highContrast TINYINT(1) NOT NULL DEFAULT 0,
        simpleMode TINYINT(1) NOT NULL DEFAULT 0,
        defaultUnitBySociety JSON NOT NULL DEFAULT ('{}'),
        homeLayout JSON NOT NULL DEFAULT ('{}'),
        dismissedTips JSON NOT NULL DEFAULT ('[]'),
        lastSeenVersions JSON NOT NULL DEFAULT ('{}'),
        lastHomeSeenAt DATETIME(3) NULL,
        onboardingCompletedAt DATETIME(3) NULL,
        pushPromptSnoozedUntil DATETIME(3) NULL,
        dataExportStatus VARCHAR(10) NOT NULL DEFAULT 'NONE',
        dataExportRequestedAt DATETIME(3) NULL,
        dataExportReadyAt DATETIME(3) NULL,
        dataExportExpiresAt DATETIME(3) NULL,
        aiConsent JSON NULL,
        dataExportFileId BIGINT UNSIGNED NULL,
        dataExportError VARCHAR(200) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_rp_user (userId),
        KEY ix_rp_export_status (dataExportStatus, dataExportExpiresAt),
        CONSTRAINT fk_rp_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT ck_rp_language CHECK (language IS NULL OR language IN ('en-IN','hi-IN','mr-IN','gu-IN','ta-IN','te-IN','kn-IN','bn-IN')),
        CONSTRAINT ck_rp_theme CHECK (themeMode IN ('SYSTEM','LIGHT','DARK')),
        CONSTRAINT ck_rp_text_size CHECK (textSize IN ('NORMAL','LARGE','XLARGE')),
        CONSTRAINT ck_rp_export_status CHECK (dataExportStatus IN ('NONE','QUEUED','RUNNING','READY','FAILED','EXPIRED')),
        CONSTRAINT ck_rp_export_state CHECK ((dataExportStatus = 'READY' AND dataExportFileId IS NOT NULL AND dataExportExpiresAt IS NOT NULL) OR dataExportStatus <> 'READY'),
        CONSTRAINT ck_rp_snooze CHECK (pushPromptSnoozedUntil IS NULL OR pushPromptSnoozedUntil > createdAt)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS resident_preferences');
  },
};
