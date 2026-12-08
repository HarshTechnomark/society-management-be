'use strict';
/**
 * Module 24 (section 7.3): `kpi_snapshots`, one value per (scope, society, local date, KPI, dimension), written only by the jobs
 * `reports:kpi-snapshot`, `reports:kpi-snapshot-platform` and `reports:risk-score` (upsert on the unique key). Platform rows have
 * `societyId` NULL; the generated `scopeSocietyId` (0 for them) lets the unique key work. Never written by users.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE kpi_snapshots (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        scope VARCHAR(8) NOT NULL DEFAULT 'SOCIETY',
        societyId BIGINT UNSIGNED NULL,
        scopeSocietyId BIGINT UNSIGNED AS (IFNULL(societyId, 0)) STORED,
        snapshotDate DATE NOT NULL,
        kpiKey VARCHAR(60) NOT NULL,
        dimensionKey VARCHAR(40) NOT NULL DEFAULT 'ALL',
        valueInt BIGINT NOT NULL,
        unit VARCHAR(12) NOT NULL,
        computedAt DATETIME(3) NOT NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_kpi_snapshots_key (scope, scopeSocietyId, snapshotDate, kpiKey, dimensionKey),
        KEY ix_kpi_snapshots_trend (societyId, kpiKey, dimensionKey, snapshotDate),
        KEY ix_kpi_snapshots_date (snapshotDate),
        CONSTRAINT fk_kpi_snapshots_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT ck_kpi_snapshots_scope CHECK ((scope = 'SOCIETY' AND societyId IS NOT NULL) OR (scope = 'PLATFORM' AND societyId IS NULL)),
        CONSTRAINT ck_kpi_snapshots_unit CHECK (unit IN ('PAISE','COUNT','BASIS_POINTS')),
        CONSTRAINT ck_kpi_snapshots_value CHECK (unit = 'PAISE' OR valueInt >= 0),
        CONSTRAINT ck_kpi_snapshots_key CHECK (REGEXP_LIKE(kpiKey, '^[a-z]+[.][a-z0-9_]+$', 'c')),
        CONSTRAINT ck_kpi_snapshots_dimension CHECK (REGEXP_LIKE(dimensionKey, '^(ALL|building:[0-9]+|unit:[0-9]+)$', 'c'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS kpi_snapshots');
  },
};
