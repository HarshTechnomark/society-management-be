'use strict';
/**
 * Module 19 section 7.1: `parking_slots`. Not paranoid (slots archive by status). The three generated keys back BR-19-1 (code unique among
 * non-archived slots), BR-19-5 (a PARKING_ONLY unit linked to at most one non-archived slot) and BR-19-6 (an EV meter on at most one slot).
 * `evMeterId` has no FK yet: module 21 adds `fk_ps_ev_meter` (ON DELETE RESTRICT) when `utility_meters` exists.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE parking_slots (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        slotCode VARCHAR(20) NOT NULL,
        structureType VARCHAR(20) NOT NULL,
        vehicleClass VARCHAR(12) NOT NULL,
        slotUsage VARCHAR(20) NOT NULL DEFAULT 'RESIDENT',
        isCovered TINYINT(1) NOT NULL DEFAULT 1,
        sizeCategory VARCHAR(10) NOT NULL DEFAULT 'STANDARD',
        levelLabel VARCHAR(20) NULL,
        locationNodeId BIGINT UNSIGNED NULL,
        unitId BIGINT UNSIGNED NULL,
        isEvCharging TINYINT(1) NOT NULL DEFAULT 0,
        evChargerType VARCHAR(16) NULL,
        evRatedKw DECIMAL(4,1) NULL,
        evMeterId BIGINT UNSIGNED NULL,
        mapX SMALLINT UNSIGNED NULL,
        mapY SMALLINT UNSIGNED NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
        archivedAt DATETIME(3) NULL,
        notes VARCHAR(300) NULL,
        activeCodeKey VARCHAR(20) GENERATED ALWAYS AS (IF(status <> 'ARCHIVED', slotCode, NULL)) STORED,
        activeUnitKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status <> 'ARCHIVED', unitId, NULL)) STORED,
        activeMeterKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status <> 'ARCHIVED', evMeterId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ps_code (societyId, activeCodeKey),
        UNIQUE KEY uq_ps_unit (societyId, activeUnitKey),
        UNIQUE KEY uq_ps_meter (societyId, activeMeterKey),
        KEY ix_ps_list (societyId, status, vehicleClass, slotUsage, slotCode),
        KEY ix_ps_location (societyId, locationNodeId),
        KEY ix_ps_unit_fk (unitId),
        KEY ix_ps_location_fk (locationNodeId),
        KEY ix_ps_created_by (createdBy),
        KEY ix_ps_updated_by (updatedBy),
        CONSTRAINT fk_ps_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ps_location FOREIGN KEY (locationNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ps_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ps_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ps_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ps_code CHECK (REGEXP_LIKE(slotCode, '^[A-Z0-9][A-Z0-9-]{0,19}$', 'c')),
        CONSTRAINT ck_ps_structure CHECK (structureType IN ('BASEMENT','STILT','PODIUM','OPEN','COVERED_SHED','MECHANICAL_STACK')),
        CONSTRAINT ck_ps_class CHECK (vehicleClass IN ('TWO_WHEELER','FOUR_WHEELER')),
        CONSTRAINT ck_ps_usage CHECK (slotUsage IN ('RESIDENT','GUEST','RESERVED','DIFFERENTLY_ABLED')),
        CONSTRAINT ck_ps_size CHECK (sizeCategory IN ('SMALL','STANDARD','LARGE')),
        CONSTRAINT ck_ps_charger CHECK (evChargerType IS NULL OR evChargerType IN ('AC_SOCKET_15A','AC_TYPE2','DC_CCS2','BHARAT_AC001','BHARAT_DC001')),
        CONSTRAINT ck_ps_kw CHECK (evRatedKw IS NULL OR evRatedKw BETWEEN 1.0 AND 60.0),
        CONSTRAINT ck_ps_map_range CHECK ((mapX IS NULL OR mapX <= 10000) AND (mapY IS NULL OR mapY <= 10000)),
        CONSTRAINT ck_ps_status CHECK (status IN ('ACTIVE','OUT_OF_SERVICE','ARCHIVED')),
        CONSTRAINT ck_ps_ev CHECK (isEvCharging = 1 OR (evChargerType IS NULL AND evRatedKw IS NULL AND evMeterId IS NULL)),
        CONSTRAINT ck_ps_ev_type CHECK (isEvCharging = 0 OR evChargerType IS NOT NULL),
        CONSTRAINT ck_ps_map CHECK ((mapX IS NULL) = (mapY IS NULL)),
        CONSTRAINT ck_ps_unit_usage CHECK (unitId IS NULL OR slotUsage = 'RESIDENT'),
        CONSTRAINT ck_ps_archived CHECK ((status = 'ARCHIVED') = (archivedAt IS NOT NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS parking_slots');
  },
};
