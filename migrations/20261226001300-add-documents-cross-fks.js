'use strict';
/**
 * Module 23 sections 7.7 and 7.11: the foreign keys modules 19 and 21 left for module 23, `fk_pv_rule_violation`
 * (`parking_violations.ruleViolationId` → `rule_violations`, RESTRICT) and `fk_assets_compliance_item` (`assets.complianceItemId` →
 * `compliance_items`, SET NULL). Seeded and dev databases hold ids the module 19 / 21 placeholders invented (no such row here), so each FK
 * is added only when no orphan id exists; otherwise a WARN is printed and the FK is skipped (README D4). Re-running the migration is not
 * possible once recorded: the integrator adds a skipped FK by hand after replacing the stub ids.
 */
const FKS = [
  {
    table: 'parking_violations',
    column: 'ruleViolationId',
    name: 'fk_pv_rule_violation',
    ref: 'rule_violations',
    action: 'RESTRICT',
  },
  {
    table: 'assets',
    column: 'complianceItemId',
    name: 'fk_assets_compliance_item',
    ref: 'compliance_items',
    action: 'SET NULL',
  },
];

module.exports = {
  async up(qi) {
    for (const fk of FKS) {
      const [rows] = await qi.sequelize.query(
        `SELECT COUNT(*) AS n FROM ${fk.table} t LEFT JOIN ${fk.ref} r ON r.id = t.${fk.column} WHERE t.${fk.column} IS NOT NULL AND r.id IS NULL`,
      );
      const orphans = Number(rows[0].n);
      if (orphans > 0) {
        globalThis.console.warn(
          `WARN ${fk.name} skipped: ${orphans} ${fk.table}.${fk.column} value(s) point at no ${fk.ref} row (README D4)`,
        );
        continue;
      }
      await qi.sequelize.query(
        `ALTER TABLE ${fk.table} ADD CONSTRAINT ${fk.name} FOREIGN KEY (${fk.column}) REFERENCES ${fk.ref} (id) ON DELETE ${fk.action}`,
      );
    }
  },
  async down(qi) {
    for (const fk of FKS) {
      const [rows] = await qi.sequelize.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = ?',
        { replacements: [fk.name] },
      );
      if (Number(rows[0].n) > 0)
        await qi.sequelize.query(`ALTER TABLE ${fk.table} DROP FOREIGN KEY ${fk.name}`);
    }
  },
};
