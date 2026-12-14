'use strict';
/** Module 26 section 7.9: `group_members` (one row per user per group; a group keeps at least one ACTIVE ADMIN, BR-26-50). Prefix `gm`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE group_members (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        groupId BIGINT UNSIGNED NOT NULL,
        userId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        role VARCHAR(6) NOT NULL DEFAULT 'MEMBER',
        status VARCHAR(8) NOT NULL,
        requestMessage VARCHAR(200) NULL,
        decidedBy BIGINT UNSIGNED NULL,
        decidedAt DATETIME(3) NULL,
        joinedAt DATETIME(3) NULL,
        notifyMuted TINYINT(1) NOT NULL DEFAULT 0,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_gm_group_user (groupId, userId),
        KEY ix_gm_group_status (groupId, status, role),
        KEY ix_gm_user (societyId, userId, status),
        KEY ix_gm_unit (unitId),
        CONSTRAINT fk_gm_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_gm_group FOREIGN KEY (groupId) REFERENCES \`groups\` (id) ON DELETE RESTRICT,
        CONSTRAINT fk_gm_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE CASCADE,
        CONSTRAINT fk_gm_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_gm_decided_by FOREIGN KEY (decidedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_gm_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_gm_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_gm_role CHECK (role IN ('ADMIN','MEMBER')),
        CONSTRAINT ck_gm_status CHECK (status IN ('PENDING','ACTIVE','REJECTED','LEFT','REMOVED')),
        CONSTRAINT ck_gm_admin CHECK (role = 'MEMBER' OR status = 'ACTIVE')
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS group_members');
  },
};
