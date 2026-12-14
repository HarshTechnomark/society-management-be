'use strict';
/**
 * Module 26 section 7.6: `post_reports`, the reports, blocks and sanctions ledger (`kind` REPORT, BLOCK, SANCTION; every query filters on
 * `kind`). Deviation: `dedupeKey` cannot be a STORED generated column (its base column `actorUserId` has ON DELETE CASCADE), so it is a
 * plain column filled by the model (`beforeValidate`) and pinned to the spec formula by `ck_pr_dedupe`; `uq_pr_once` is unchanged.
 * Prefix `pr`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE post_reports (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        kind VARCHAR(8) NOT NULL,
        targetType VARCHAR(10) NOT NULL,
        targetId BIGINT UNSIGNED NOT NULL,
        targetUserId BIGINT UNSIGNED NOT NULL,
        actorUserId BIGINT UNSIGNED NOT NULL,
        actorUnitId BIGINT UNSIGNED NULL,
        reasonCode VARCHAR(16) NULL,
        details VARCHAR(500) NULL,
        sanctionType VARCHAR(12) NULL,
        status VARCHAR(9) NOT NULL,
        endsAt DATETIME(3) NULL,
        sourceReportId BIGINT UNSIGNED NULL,
        resolvedBy BIGINT UNSIGNED NULL,
        resolvedAt DATETIME(3) NULL,
        resolutionNote VARCHAR(300) NULL,
        dedupeKey VARCHAR(60) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_pr_once (kind, dedupeKey),
        KEY ix_pr_queue (societyId, kind, status, targetType, targetId),
        KEY ix_pr_target (societyId, kind, targetType, targetId, status),
        KEY ix_pr_user (societyId, targetUserId, kind, status, endsAt),
        KEY ix_pr_actor (societyId, actorUserId, kind, createdAt),
        KEY ix_pr_expiry (kind, status, endsAt),
        CONSTRAINT fk_pr_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pr_target_user FOREIGN KEY (targetUserId) REFERENCES users (id) ON DELETE CASCADE,
        CONSTRAINT fk_pr_actor_user FOREIGN KEY (actorUserId) REFERENCES users (id) ON DELETE CASCADE,
        CONSTRAINT fk_pr_actor_unit FOREIGN KEY (actorUnitId) REFERENCES units (id) ON DELETE SET NULL,
        CONSTRAINT fk_pr_source FOREIGN KEY (sourceReportId) REFERENCES post_reports (id) ON DELETE SET NULL,
        CONSTRAINT fk_pr_resolved_by FOREIGN KEY (resolvedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_pr_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_pr_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_pr_kind CHECK (kind IN ('REPORT','BLOCK','SANCTION')),
        CONSTRAINT ck_pr_target_type CHECK (targetType IN ('POST','COMMENT','LISTING','LOST_FOUND','USER')),
        CONSTRAINT ck_pr_reason CHECK (reasonCode IS NULL OR reasonCode IN ('SPAM','ABUSE','HARASSMENT','SCAM','UNSAFE','PRIVACY','PROHIBITED_ITEM','MISLEADING','REPEAT_VIOLATION','OTHER')),
        CONSTRAINT ck_pr_sanction_type CHECK (sanctionType IS NULL OR sanctionType IN ('WARNING','POSTING_BAN')),
        CONSTRAINT ck_pr_status CHECK (status IN ('OPEN','UPHELD','DISMISSED','ACTIVE','LIFTED','EXPIRED')),
        CONSTRAINT ck_pr_report CHECK (kind <> 'REPORT' OR (reasonCode IS NOT NULL AND reasonCode <> 'REPEAT_VIOLATION' AND status IN ('OPEN','UPHELD','DISMISSED') AND sanctionType IS NULL)),
        CONSTRAINT ck_pr_block CHECK (kind <> 'BLOCK' OR (targetType = 'USER' AND targetId = targetUserId AND status IN ('ACTIVE','LIFTED') AND sanctionType IS NULL AND reasonCode IS NULL)),
        CONSTRAINT ck_pr_sanction CHECK (kind <> 'SANCTION' OR (targetType = 'USER' AND targetId = targetUserId AND sanctionType IS NOT NULL AND reasonCode IS NOT NULL AND status IN ('ACTIVE','LIFTED','EXPIRED'))),
        CONSTRAINT ck_pr_not_self CHECK (actorUserId <> targetUserId),
        CONSTRAINT ck_pr_dedupe CHECK (dedupeKey <=> IF(kind = 'SANCTION', NULL, CONCAT(actorUserId, ':', targetType, ':', targetId)))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS post_reports');
  },
};
