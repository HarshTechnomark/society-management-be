'use strict';
/**
 * Module 22 section 7.3: `agenda_items`, one table for agenda items (`kind = 'AGENDA'`) and action items (`kind = 'ACTION'`). `activeSeqKey`
 * (generated) backs `uq_ai_seq` for live AGENDA rows; reorder moves `seq + 1000` first (BR-22-23). Paranoid, versioned. Prefix `ai`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE agenda_items (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        meetingId BIGINT UNSIGNED NOT NULL,
        kind VARCHAR(6) NOT NULL,
        seq SMALLINT UNSIGNED NOT NULL,
        title VARCHAR(250) NOT NULL,
        description VARCHAR(5000) NULL,
        presenterUserId BIGINT UNSIGNED NULL,
        notes VARCHAR(5000) NULL,
        outcome VARCHAR(10) NOT NULL DEFAULT 'PENDING',
        requiresResolution TINYINT(1) NOT NULL DEFAULT 0,
        resolutionKind VARCHAR(8) NULL,
        draftResolutionText VARCHAR(2000) NULL,
        addedAfterPublish TINYINT(1) NOT NULL DEFAULT 0,
        attachmentFileIds JSON NULL,
        durationMinutes SMALLINT UNSIGNED NULL,
        parentItemId BIGINT UNSIGNED NULL,
        ownerUserId BIGINT UNSIGNED NULL,
        dueDate DATE NULL,
        actionStatus VARCHAR(12) NULL,
        completedAt DATETIME(3) NULL,
        completionNote VARCHAR(500) NULL,
        cancelReason VARCHAR(300) NULL,
        lastReminderOn DATE NULL,
        lastOverdueNoticeOn DATE NULL,
        escalatedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        activeSeqKey SMALLINT UNSIGNED GENERATED ALWAYS AS (IF(kind = 'AGENDA' AND deletedAt IS NULL, seq, NULL)) STORED,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ai_seq (meetingId, activeSeqKey),
        KEY ix_ai_owner_due (societyId, ownerUserId, actionStatus, dueDate),
        KEY ix_ai_meeting (meetingId, kind),
        CONSTRAINT fk_ai_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ai_meeting FOREIGN KEY (meetingId) REFERENCES meetings (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ai_parent FOREIGN KEY (parentItemId) REFERENCES agenda_items (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ai_presenter FOREIGN KEY (presenterUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ai_owner FOREIGN KEY (ownerUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ai_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ai_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ai_kind CHECK (kind IN ('AGENDA','ACTION')),
        CONSTRAINT ck_ai_outcome CHECK (outcome IN ('PENDING','DISCUSSED','RESOLVED','DEFERRED','NOT_TAKEN')),
        CONSTRAINT ck_ai_res_kind CHECK (resolutionKind IS NULL OR resolutionKind IN ('ORDINARY','SPECIAL')),
        CONSTRAINT ck_ai_status CHECK (actionStatus IS NULL OR actionStatus IN ('OPEN','IN_PROGRESS','DONE','CANCELLED')),
        CONSTRAINT ck_ai_duration CHECK (durationMinutes IS NULL OR durationMinutes BETWEEN 1 AND 600),
        CONSTRAINT ck_ai_seq CHECK ((kind = 'ACTION' AND seq = 0) OR (kind = 'AGENDA' AND seq >= 1)),
        CONSTRAINT ck_ai_action CHECK (kind = 'AGENDA' OR (ownerUserId IS NOT NULL AND dueDate IS NOT NULL AND actionStatus IS NOT NULL)),
        CONSTRAINT ck_ai_resolution CHECK (requiresResolution = 0 OR resolutionKind IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS agenda_items');
  },
};
