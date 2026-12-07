'use strict';
/**
 * Module 23 section 7.9: `compliance_occurrences` (one due date of an item; history, not paranoid). Unique `(itemId, dueDate)` makes the
 * generator idempotent (BR-23-63). Prefix `co`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE compliance_occurrences (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        itemId BIGINT UNSIGNED NOT NULL,
        dueDate DATE NOT NULL,
        periodLabel VARCHAR(40) NOT NULL,
        status VARCHAR(14) NOT NULL DEFAULT 'UPCOMING',
        completedOn DATE NULL,
        completedBy BIGINT UNSIGNED NULL,
        completionNote VARCHAR(500) NULL,
        certificateNo VARCHAR(60) NULL,
        validUntil DATE NULL,
        evidenceDocumentId BIGINT UNSIGNED NULL,
        notApplicableReason VARCHAR(300) NULL,
        closedBySource TINYINT(1) NOT NULL DEFAULT 0,
        escalationLevel TINYINT UNSIGNED NOT NULL DEFAULT 0,
        lastReminderOffset SMALLINT UNSIGNED NULL,
        overdueNotifiedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_co_item_due (itemId, dueDate),
        KEY ix_co_status_due (societyId, status, dueDate),
        KEY ix_co_item (societyId, itemId, status),
        KEY ix_co_evidence (evidenceDocumentId),
        CONSTRAINT fk_co_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_co_item FOREIGN KEY (itemId) REFERENCES compliance_items (id) ON DELETE RESTRICT,
        CONSTRAINT fk_co_evidence FOREIGN KEY (evidenceDocumentId) REFERENCES documents (id) ON DELETE RESTRICT,
        CONSTRAINT fk_co_completed_by FOREIGN KEY (completedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_co_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_co_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_co_status CHECK (status IN ('UPCOMING','DUE','OVERDUE','COMPLETED','NOT_APPLICABLE')),
        CONSTRAINT ck_co_done CHECK (status <> 'COMPLETED' OR completedOn IS NOT NULL),
        CONSTRAINT ck_co_na CHECK (status <> 'NOT_APPLICABLE' OR notApplicableReason IS NOT NULL),
        CONSTRAINT ck_co_level CHECK (escalationLevel <= 2),
        CONSTRAINT ck_co_valid CHECK (validUntil IS NULL OR completedOn IS NULL OR validUntil > completedOn)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS compliance_occurrences');
  },
};
