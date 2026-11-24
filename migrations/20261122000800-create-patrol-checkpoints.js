'use strict';
/** Module 17 section 7.7: `patrol_checkpoints`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE patrol_checkpoints (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        locationNodeId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(80) NOT NULL,
        scanToken CHAR(16) NOT NULL,
        nfcUid VARCHAR(32) NULL,
        latitude DECIMAL(9,6) NULL,
        longitude DECIMAL(9,6) NULL,
        radiusMeters SMALLINT UNSIGNED NOT NULL DEFAULT 50,
        instructions VARCHAR(300) NULL,
        sortOrder SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
        archivedAt DATETIME(3) NULL,
        tokenRotatedAt DATETIME(3) NULL,
        activeNameKey VARCHAR(80) GENERATED ALWAYS AS (IF(status = 'ACTIVE', name, NULL)) STORED,
        activeNfcKey VARCHAR(32) GENERATED ALWAYS AS (IF(status = 'ACTIVE', nfcUid, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_cp_token (scanToken),
        UNIQUE KEY uq_cp_name (societyId, activeNameKey),
        UNIQUE KEY uq_cp_nfc (societyId, activeNfcKey),
        KEY ix_cp_node (locationNodeId),
        KEY ix_cp_status (societyId, status, sortOrder),
        CONSTRAINT fk_cp_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_cp_node FOREIGN KEY (locationNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT ck_cp_status CHECK (status IN ('ACTIVE','ARCHIVED')),
        CONSTRAINT ck_cp_radius CHECK (radiusMeters BETWEEN 10 AND 500),
        CONSTRAINT ck_cp_coords CHECK ((latitude IS NULL) = (longitude IS NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS patrol_checkpoints');
  },
};
