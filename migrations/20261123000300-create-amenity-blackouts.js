'use strict';
/** Module 18 section 7.3: `amenity_blackouts` (`amenityId` NULL = every amenity of the society). Not paranoid: started blackouts are only shortened. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE amenity_blackouts (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        amenityId BIGINT UNSIGNED NULL,
        kind VARCHAR(15) NOT NULL,
        title VARCHAR(120) NOT NULL,
        startAt DATETIME(3) NOT NULL,
        endAt DATETIME(3) NOT NULL,
        cancelExisting TINYINT(1) NOT NULL DEFAULT 1,
        cancelledCount INT UNSIGNED NOT NULL DEFAULT 0,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        KEY ix_blackouts_amenity_time (societyId, amenityId, startAt, endAt),
        KEY ix_blackouts_society_time (societyId, startAt),
        KEY ix_blackouts_amenity_fk (amenityId),
        CONSTRAINT fk_blackouts_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_blackouts_amenity FOREIGN KEY (amenityId) REFERENCES amenities (id) ON DELETE RESTRICT,
        CONSTRAINT ck_blackouts_kind CHECK (kind IN ('MAINTENANCE','SOCIETY_EVENT','HOLIDAY','OTHER')),
        CONSTRAINT ck_blackouts_range CHECK (endAt > startAt)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS amenity_blackouts');
  },
};
