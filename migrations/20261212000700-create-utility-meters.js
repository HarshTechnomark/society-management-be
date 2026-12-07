'use strict';
/**
 * Module 21 section 7.9: `utility_meters`. Versioned, not paranoid (status REMOVED). `billableKey` (generated) backs BR-21-62 (one ACTIVE billable
 * meter per unit and type). Prefix `um`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE utility_meters (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        meterCode VARCHAR(30) NOT NULL,
        meterType VARCHAR(18) NOT NULL,
        scope VARCHAR(14) NOT NULL,
        unitId BIGINT UNSIGNED NULL,
        assetId BIGINT UNSIGNED NULL,
        locationNodeId BIGINT UNSIGNED NULL,
        uom VARCHAR(6) NOT NULL,
        multiplier DECIMAL(10,4) NOT NULL DEFAULT 1.0000,
        isBillable TINYINT(1) NOT NULL DEFAULT 0,
        billableKey VARCHAR(40) GENERATED ALWAYS AS (IF(isBillable = 1 AND status = 'ACTIVE', CONCAT(unitId, ':', meterType), NULL)) STORED,
        serialNo VARCHAR(60) NULL,
        installedOn DATE NULL,
        initialReadingMilli BIGINT NOT NULL DEFAULT 0,
        lastReadingMilli BIGINT NULL,
        lastReadingDate DATE NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
        statusChangedAt DATETIME(3) NULL,
        replacedByMeterId BIGINT UNSIGNED NULL,
        notes VARCHAR(500) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_um_code (societyId, meterCode),
        UNIQUE KEY uq_um_billable (societyId, billableKey),
        KEY ix_um_unit (societyId, unitId, meterType, status),
        KEY ix_um_type (societyId, meterType, scope, status),
        KEY ix_um_asset (societyId, assetId),
        CONSTRAINT fk_um_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_um_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_um_asset FOREIGN KEY (assetId) REFERENCES assets (id) ON DELETE RESTRICT,
        CONSTRAINT fk_um_location FOREIGN KEY (locationNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_um_replaced_by FOREIGN KEY (replacedByMeterId) REFERENCES utility_meters (id) ON DELETE RESTRICT,
        CONSTRAINT fk_um_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_um_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_um_code CHECK (REGEXP_LIKE(meterCode, '^[A-Z0-9][A-Z0-9-]{1,29}$', 'c')),
        CONSTRAINT ck_um_type CHECK (meterType IN ('WATER','ELECTRICITY','GAS','DG_RUN_HOURS','SOLAR_GENERATION','OTHER')),
        CONSTRAINT ck_um_scope CHECK (scope IN ('SOCIETY_MAIN','COMMON','UNIT','ASSET')),
        CONSTRAINT ck_um_uom CHECK (uom IN ('KL','KWH','SCM','HOURS','UNITS')),
        CONSTRAINT ck_um_multiplier CHECK (multiplier BETWEEN 0.0001 AND 10000),
        CONSTRAINT ck_um_initial CHECK (initialReadingMilli BETWEEN 0 AND 1000000000000000),
        CONSTRAINT ck_um_status CHECK (status IN ('ACTIVE','FAULTY','REPLACED','REMOVED')),
        CONSTRAINT ck_um_unit CHECK ((scope = 'UNIT') = (unitId IS NOT NULL)),
        CONSTRAINT ck_um_asset CHECK ((scope = 'ASSET') = (assetId IS NOT NULL)),
        CONSTRAINT ck_um_billable CHECK (isBillable = 0 OR (scope = 'UNIT' AND meterType IN ('WATER','ELECTRICITY','GAS')))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS utility_meters');
  },
};
