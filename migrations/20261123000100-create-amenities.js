'use strict';
/**
 * Module 18 section 7.1: `amenities`. `coverPhotoFileId` has no FK (module 01 owns `files`, as `users.photoFileId` and the module 17 photo
 * columns); `activeNameKey` is the generated key of BR-18-1 (unique name among non-deleted amenities).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE amenities (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(80) NOT NULL,
        activeNameKey VARCHAR(80) GENERATED ALWAYS AS (IF(deletedAt IS NULL, LOWER(name), NULL)) STORED,
        amenityType VARCHAR(20) NOT NULL,
        description VARCHAR(1000) NULL,
        locationNodeId BIGINT UNSIGNED NOT NULL,
        coverPhotoFileId BIGINT UNSIGNED NULL,
        capacity SMALLINT UNSIGNED NOT NULL,
        bookingMode VARCHAR(10) NOT NULL DEFAULT 'EXCLUSIVE',
        slotModel VARCHAR(15) NOT NULL DEFAULT 'FREE_DURATION',
        fixedSlots JSON NULL,
        openingHours JSON NOT NULL,
        slotGranularityMinutes SMALLINT UNSIGNED NULL,
        minDurationMinutes SMALLINT UNSIGNED NULL,
        maxDurationMinutes SMALLINT UNSIGNED NULL,
        bufferMinutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        checkInTime TIME NULL,
        checkOutTime TIME NULL,
        minNights TINYINT UNSIGNED NULL,
        maxNights TINYINT UNSIGNED NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
        inactiveReason VARCHAR(300) NULL,
        sortOrder SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_amenities_name (societyId, activeNameKey),
        KEY ix_amenities_society_status (societyId, status, sortOrder),
        KEY ix_amenities_location (locationNodeId),
        KEY ix_amenities_photo (coverPhotoFileId),
        CONSTRAINT fk_amenities_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_amenities_location FOREIGN KEY (locationNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT ck_amenities_type CHECK (amenityType IN ('CLUBHOUSE','PARTY_HALL','GYM','POOL','COURT','GUEST_ROOM','TERRACE','GARDEN','OTHER')),
        CONSTRAINT ck_amenities_mode CHECK (bookingMode IN ('EXCLUSIVE','SHARED')),
        CONSTRAINT ck_amenities_model CHECK (slotModel IN ('FIXED_SLOTS','FREE_DURATION','NIGHTLY')),
        CONSTRAINT ck_amenities_status CHECK (status IN ('ACTIVE','INACTIVE')),
        CONSTRAINT ck_amenities_capacity CHECK (capacity BETWEEN 1 AND 2000),
        CONSTRAINT ck_amenities_buffer CHECK (bufferMinutes <= 240),
        CONSTRAINT ck_amenities_sort CHECK (sortOrder <= 999),
        CONSTRAINT ck_amenities_shared_fixed CHECK (bookingMode <> 'SHARED' OR slotModel = 'FIXED_SLOTS'),
        CONSTRAINT ck_amenities_nightly_exclusive CHECK (slotModel <> 'NIGHTLY' OR bookingMode = 'EXCLUSIVE'),
        CONSTRAINT ck_amenities_free_fields CHECK (slotModel <> 'FREE_DURATION' OR (slotGranularityMinutes IS NOT NULL AND minDurationMinutes IS NOT NULL AND maxDurationMinutes IS NOT NULL AND minDurationMinutes <= maxDurationMinutes)),
        CONSTRAINT ck_amenities_nightly_fields CHECK (slotModel <> 'NIGHTLY' OR (checkInTime IS NOT NULL AND checkOutTime IS NOT NULL AND minNights IS NOT NULL AND maxNights IS NOT NULL AND minNights <= maxNights AND checkOutTime <= checkInTime)),
        CONSTRAINT ck_amenities_fixed_fields CHECK (slotModel <> 'FIXED_SLOTS' OR fixedSlots IS NOT NULL),
        CONSTRAINT ck_amenities_inactive_reason CHECK (status <> 'INACTIVE' OR inactiveReason IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS amenities');
  },
};
