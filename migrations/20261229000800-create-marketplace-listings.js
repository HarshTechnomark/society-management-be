'use strict';
/**
 * Module 26 section 7.8: `marketplace_listings` (sell, buy and free listings; no payments). Paranoid. FULLTEXT ngram on title and
 * description. Prefix `listings`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE marketplace_listings (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        sellerUserId BIGINT UNSIGNED NOT NULL,
        sellerUnitId BIGINT UNSIGNED NOT NULL,
        listingType VARCHAR(4) NOT NULL,
        category VARCHAR(12) NOT NULL,
        title VARCHAR(100) NOT NULL,
        description VARCHAR(2000) NOT NULL DEFAULT '',
        pricePaise BIGINT NULL,
        isNegotiable TINYINT(1) NOT NULL DEFAULT 0,
        itemCondition VARCHAR(8) NULL,
        photoFileIds JSON NOT NULL DEFAULT (JSON_ARRAY()),
        contactMode VARCHAR(15) NOT NULL DEFAULT 'FLAT_LABEL',
        filterFlags JSON NOT NULL DEFAULT (JSON_ARRAY()),
        status VARCHAR(14) NOT NULL,
        statusReason VARCHAR(14) NULL,
        statusBeforeHide VARCHAR(14) NULL,
        moderatedBy BIGINT UNSIGNED NULL,
        moderatedAt DATETIME(3) NULL,
        moderationNote VARCHAR(300) NULL,
        openReportCount INT UNSIGNED NOT NULL DEFAULT 0,
        interestCount INT UNSIGNED NOT NULL DEFAULT 0,
        renewCount TINYINT UNSIGNED NOT NULL DEFAULT 0,
        publishedAt DATETIME(3) NULL,
        expiresAt DATETIME(3) NULL,
        expiryNoticeSentAt DATETIME(3) NULL,
        closedAt DATETIME(3) NULL,
        editedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        KEY ix_listings_browse (societyId, status, listingType, category, publishedAt),
        KEY ix_listings_seller (societyId, sellerUserId, status),
        KEY ix_listings_expiry (status, expiresAt),
        KEY ix_listings_status (societyId, status, updatedAt),
        KEY ix_listings_unit (sellerUnitId),
        FULLTEXT KEY ft_listings_text (title, description) WITH PARSER ngram,
        CONSTRAINT fk_listings_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_listings_seller FOREIGN KEY (sellerUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_listings_seller_unit FOREIGN KEY (sellerUnitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_listings_moderated_by FOREIGN KEY (moderatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_listings_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_listings_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_listings_type CHECK (listingType IN ('SELL','BUY','FREE')),
        CONSTRAINT ck_listings_category CHECK (category IN ('FURNITURE','ELECTRONICS','APPLIANCES','BOOKS','KIDS','CLOTHING','SPORTS','PLANTS','OTHER')),
        CONSTRAINT ck_listings_item_condition CHECK (itemCondition IS NULL OR itemCondition IN ('NEW','LIKE_NEW','GOOD','FAIR')),
        CONSTRAINT ck_listings_contact CHECK (contactMode IN ('FLAT_LABEL','CONTACT_REQUEST')),
        CONSTRAINT ck_listings_status CHECK (status IN ('PENDING_REVIEW','ACTIVE','SOLD','EXPIRED','HIDDEN','REMOVED','DELETED')),
        CONSTRAINT ck_listings_reason CHECK (statusReason IS NULL OR statusReason IN ('REPORTS','MODERATOR','SOCIETY_WORD','APPROVAL_MODE','AUTHOR_EDIT')),
        CONSTRAINT ck_listings_before_hide CHECK (statusBeforeHide IS NULL OR statusBeforeHide IN ('PENDING_REVIEW','ACTIVE','SOLD','EXPIRED')),
        CONSTRAINT ck_listings_price CHECK ((listingType = 'SELL' AND pricePaise BETWEEN 100 AND 10000000) OR (listingType = 'BUY' AND (pricePaise IS NULL OR pricePaise BETWEEN 100 AND 10000000)) OR (listingType = 'FREE' AND pricePaise IS NULL)),
        CONSTRAINT ck_listings_condition CHECK ((listingType = 'BUY') = (itemCondition IS NULL)),
        CONSTRAINT ck_listings_photos CHECK (JSON_TYPE(photoFileIds) = 'ARRAY' AND JSON_LENGTH(photoFileIds) <= 5),
        CONSTRAINT ck_listings_flags CHECK (JSON_TYPE(filterFlags) = 'ARRAY'),
        CONSTRAINT ck_listings_renew CHECK (renewCount <= 2)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS marketplace_listings');
  },
};
