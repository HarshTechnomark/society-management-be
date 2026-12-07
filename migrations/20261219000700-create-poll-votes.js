'use strict';
/**
 * Module 22 section 7.7: `poll_votes`, the VOTER ROLL of a poll: one row per voter with identity and a state, and for a secret ballot never a
 * choice (BR-22-74). `isAnonymous` is copied from the poll so `ck_pvo_anon` makes a stored choice impossible for an anonymous voter (BR-22-74;
 * the column is named there, not in the 7.7 table). Versioned. Spec names `uq_pv_*`, `ck_pv_cast`, `ck_pv_reason`, `fk_pv_poll|unit|user`;
 * other constraints use `pvo` (`pv` is taken by `parking_violations`).
 * Triggers (BR-22-77): `trg_pv_no_unvote` (VOTED never goes back, castAt never cleared), `trg_pv_no_delete` (VOTED rows are never deleted,
 * except by the module 05 purge with `@governance_purge = 1`). Skipped with a warning when the server refuses triggers (see 000600).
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
          'WARN poll_votes trigger skipped: set log_bin_trust_function_creators=1 and re-run it\n',
        );
      }
    };
    await q(`
      CREATE TABLE poll_votes (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        pollId BIGINT UNSIGNED NOT NULL,
        voterKey VARCHAR(20) NOT NULL,
        unitId BIGINT UNSIGNED NULL,
        userId BIGINT UNSIGNED NULL,
        eligibleAs VARCHAR(9) NOT NULL DEFAULT 'OWNER',
        state VARCHAR(10) NOT NULL DEFAULT 'ELIGIBLE',
        ineligibleReason VARCHAR(16) NULL,
        isAnonymous TINYINT(1) NOT NULL DEFAULT 0,
        castAt DATETIME(3) NULL,
        castByUserId BIGINT UNSIGNED NULL,
        castChannel VARCHAR(6) NULL,
        onBehalfOfVoterId BIGINT UNSIGNED NULL,
        choiceOptionIds JSON NULL,
        proxyStatus VARCHAR(22) NOT NULL DEFAULT 'NONE',
        proxyHolderVoterId BIGINT UNSIGNED NULL,
        proxyFileId BIGINT UNSIGNED NULL,
        proxySubmittedAt DATETIME(3) NULL,
        proxyVerifiedAt DATETIME(3) NULL,
        proxyVerifiedBy BIGINT UNSIGNED NULL,
        proxyRejectReason VARCHAR(300) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_pv_poll_voter (pollId, voterKey),
        KEY ix_pv_state (pollId, state),
        KEY ix_pv_user (societyId, userId),
        KEY ix_pv_unit (pollId, unitId),
        CONSTRAINT fk_pvo_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pv_poll FOREIGN KEY (pollId) REFERENCES polls (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pv_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pv_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pvo_cast_by FOREIGN KEY (castByUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pvo_behalf FOREIGN KEY (onBehalfOfVoterId) REFERENCES poll_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pvo_holder FOREIGN KEY (proxyHolderVoterId) REFERENCES poll_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pvo_verified_by FOREIGN KEY (proxyVerifiedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pvo_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_pvo_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_pvo_key CHECK (REGEXP_LIKE(voterKey, '^[UP][0-9]{1,19}$', 'c')),
        CONSTRAINT ck_pvo_as CHECK (eligibleAs IN ('OWNER','TENANT','COMMITTEE')),
        CONSTRAINT ck_pvo_state CHECK (state IN ('ELIGIBLE','INELIGIBLE','VOTED','REMOVED')),
        CONSTRAINT ck_pvo_reason CHECK (ineligibleReason IS NULL OR ineligibleReason IN ('DUES','NO_LOGIN','OWNERSHIP_ENDED')),
        CONSTRAINT ck_pvo_channel CHECK (castChannel IS NULL OR castChannel IN ('SELF','PROXY')),
        CONSTRAINT ck_pvo_proxy_status CHECK (proxyStatus IN ('NONE','PENDING_VERIFICATION','VERIFIED','REJECTED','VOID')),
        CONSTRAINT ck_pvo_proxy CHECK (proxyStatus = 'NONE' OR proxyHolderVoterId IS NOT NULL),
        CONSTRAINT ck_pvo_anon CHECK (isAnonymous = 0 OR choiceOptionIds IS NULL),
        CONSTRAINT ck_pv_cast CHECK ((state = 'VOTED') = (castAt IS NOT NULL)),
        CONSTRAINT ck_pv_reason CHECK (state <> 'INELIGIBLE' OR ineligibleReason IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await trigger(`
      CREATE TRIGGER trg_pv_no_unvote BEFORE UPDATE ON poll_votes FOR EACH ROW
      BEGIN
        IF OLD.state = 'VOTED' AND (NEW.state <> 'VOTED' OR NEW.castAt IS NULL) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'poll_votes: a vote cannot be undone';
        END IF;
      END`);
    await trigger(`
      CREATE TRIGGER trg_pv_no_delete BEFORE DELETE ON poll_votes FOR EACH ROW
      BEGIN
        IF OLD.state = 'VOTED' AND COALESCE(@governance_purge, 0) <> 1 THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'poll_votes: a VOTED roll row cannot be deleted';
        END IF;
      END`);
  },
  async down(qi) {
    for (const t of ['trg_pv_no_unvote', 'trg_pv_no_delete'])
      await qi.sequelize.query(`DROP TRIGGER IF EXISTS ${t}`);
    await qi.sequelize.query('DROP TABLE IF EXISTS poll_votes');
  },
};
