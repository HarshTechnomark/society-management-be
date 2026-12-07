'use strict';
/**
 * Module 22 section 7.10: `election_candidates` (nominations). `voteCount` IS the ballot content (BR-22-74). `activeKey` (generated) backs
 * `uq_ec_person`: one live nomination per person per election. Versioned. Prefix `ec`. Trigger `trg_ec_counter_guard` (BR-22-77): a counter
 * changes only while the election is POLLING and only by +1; skipped with a warning when the server refuses triggers (see 000600).
 */
module.exports = {
  async up(qi) {
    const q = s => qi.sequelize.query(s);
    const trigger = async s => {
      try {
        await q(s);
      } catch (err) {
        if (!/SUPER privilege|log_bin_trust_function_creators/.test(String(err && err.message))) throw err;
        process.stderr.write(
          'WARN election_candidates trigger skipped: set log_bin_trust_function_creators=1 and re-run it\n',
        );
      }
    };
    await q(`
      CREATE TABLE election_candidates (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        electionId BIGINT UNSIGNED NOT NULL,
        userId BIGINT UNSIGNED NOT NULL,
        residentId BIGINT UNSIGNED NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        candidateName VARCHAR(150) NOT NULL,
        seatCategoryKey VARCHAR(20) NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'SUBMITTED',
        proposerVoteId BIGINT UNSIGNED NOT NULL,
        seconderVoteId BIGINT UNSIGNED NOT NULL,
        proposerConsent VARCHAR(10) NOT NULL DEFAULT 'PENDING',
        seconderConsent VARCHAR(10) NOT NULL DEFAULT 'PENDING',
        filedBy VARCHAR(5) NOT NULL DEFAULT 'SELF',
        formFileId BIGINT UNSIGNED NULL,
        manifesto VARCHAR(2000) NULL,
        photoFileId BIGINT UNSIGNED NULL,
        eligibilityCheck JSON NULL,
        rejectReason VARCHAR(500) NULL,
        scrutinisedAt DATETIME(3) NULL,
        scrutinisedBy BIGINT UNSIGNED NULL,
        withdrawnAt DATETIME(3) NULL,
        voteCount INT UNSIGNED NOT NULL DEFAULT 0,
        finalRank SMALLINT UNSIGNED NULL,
        tieFlag TINYINT(1) NOT NULL DEFAULT 0,
        drawOrder SMALLINT UNSIGNED NULL,
        activeKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status IN ('SUBMITTED','ACCEPTED','ELECTED','NOT_ELECTED'), userId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ec_person (electionId, activeKey),
        KEY ix_ec_category (electionId, seatCategoryKey, status),
        KEY ix_ec_unit (electionId, unitId),
        KEY ix_ec_user (societyId, userId),
        CONSTRAINT fk_ec_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_election FOREIGN KEY (electionId) REFERENCES elections (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_resident FOREIGN KEY (residentId) REFERENCES residents (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_proposer FOREIGN KEY (proposerVoteId) REFERENCES election_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_seconder FOREIGN KEY (seconderVoteId) REFERENCES election_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_scrutinised_by FOREIGN KEY (scrutinisedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ec_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ec_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ec_category_key CHECK (REGEXP_LIKE(seatCategoryKey, '^[A-Z][A-Z0-9_]{1,19}$', 'c')),
        CONSTRAINT ck_ec_status CHECK (status IN ('SUBMITTED','ACCEPTED','REJECTED','WITHDRAWN','ELECTED','NOT_ELECTED')),
        CONSTRAINT ck_ec_consent CHECK (proposerConsent IN ('PENDING','CONSENTED','DECLINED') AND seconderConsent IN ('PENDING','CONSENTED','DECLINED')),
        CONSTRAINT ck_ec_filed CHECK (filedBy IN ('SELF','ADMIN')),
        CONSTRAINT ck_ec_sponsors CHECK (proposerVoteId <> seconderVoteId),
        CONSTRAINT ck_ec_reject CHECK (status <> 'REJECTED' OR rejectReason IS NOT NULL),
        CONSTRAINT ck_ec_paper CHECK (filedBy = 'SELF' OR formFileId IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await trigger(`
      CREATE TRIGGER trg_ec_counter_guard BEFORE UPDATE ON election_candidates FOR EACH ROW
      BEGIN
        DECLARE eStatus VARCHAR(18);
        IF NEW.voteCount <> OLD.voteCount THEN
          SELECT status INTO eStatus FROM elections WHERE id = OLD.electionId;
          IF eStatus IS NULL OR eStatus <> 'POLLING' OR NEW.voteCount <> OLD.voteCount + 1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'election_candidates: counters change only while POLLING and only by one';
          END IF;
        END IF;
      END`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TRIGGER IF EXISTS trg_ec_counter_guard');
    await qi.sequelize.query('DROP TABLE IF EXISTS election_candidates');
  },
};
