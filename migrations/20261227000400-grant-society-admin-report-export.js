'use strict';
/**
 * Module 24: the default Society Admin role holds `reports.reports.export` (ROLES_AND_PERMISSIONS.md 3.3). The catalogue
 * sync only grants defaults when it creates a role, so the system `society_admin` roles of existing societies (made while
 * the default was view only) get the grant here. New societies get it from the role defaults. Idempotent; on a fresh database the catalogue is empty here and nothing is inserted.
 */
const KEY = 'reports.reports.export';

module.exports = {
  async up(qi) {
    await qi.sequelize.query(
      `INSERT INTO role_permissions (societyId, roleId, permissionId, createdBy, createdAt, updatedAt)
       SELECT r.societyId, r.id, p.id, NULL, NOW(), NOW()
         FROM roles r
         JOIN permissions p ON p.\`key\` = :key
        WHERE r.\`key\` = 'society_admin' AND r.isSystem = 1 AND r.deletedAt IS NULL AND r.societyId IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.roleId = r.id AND rp.permissionId = p.id)`,
      { replacements: { key: KEY } },
    );
  },

  async down(qi) {
    await qi.sequelize.query(
      `DELETE rp FROM role_permissions rp
         JOIN roles r ON r.id = rp.roleId
         JOIN permissions p ON p.id = rp.permissionId
        WHERE p.\`key\` = :key AND r.\`key\` = 'society_admin' AND r.isSystem = 1`,
      { replacements: { key: KEY } },
    );
  },
};
