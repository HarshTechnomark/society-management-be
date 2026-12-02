'use strict';
/** Module 17 section 7.1: `visitors`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE visitors (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        mobile CHAR(10) NULL,
        mobileHash CHAR(64) NULL,
        name VARCHAR(120) NOT NULL,
        company VARCHAR(80) NULL,
        visitCount INT UNSIGNED NOT NULL DEFAULT 0,
        firstVisitAt DATETIME(3) NULL,
        lastVisitAt DATETIME(3) NULL,
        anonymisedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_visitors_mobile (societyId, mobileHash),
        KEY ix_visitors_last_visit (societyId, lastVisitAt),
        KEY ix_visitors_name (societyId, name),
        CONSTRAINT fk_visitors_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT ck_visitors_mobile CHECK (mobile IS NULL OR REGEXP_LIKE(mobile, '^[6-9][0-9]{9}$')),
        CONSTRAINT ck_visitors_mobile_hash CHECK ((mobile IS NULL) = (mobileHash IS NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS visitors');
  },
};
