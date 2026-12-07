'use strict';
/**
 * Module 22 section 7.9: `election_votes`, the VOTER ROLL of an election (same rules as `poll_votes`, and no choice column at all, BR-22-74).
 * Versioned. Prefix `ev`. Triggers `trg_ev_no_unvote` and `trg_ev_no_delete` (BR-22-77; purge bypass `@governance_purge = 1`), skipped with a
 * warning when the server refuses triggers (see 000600).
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
          'WARN election_votes trigger skipped: set log_bin_trust_function_creators=1 and re-run it\n',
        );
      }
    };
    await q(`
      CREATE TABLE election_votes (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        electionId BIGINT UNSIGNED NOT NULL,
        voterKey VARCHAR(20) NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        userId BIGINT UNSIGNED NULL,
        eligibleAs VARCHAR(8) NOT NULL DEFAULT 'OWNER',
        state VARCHAR(10) NOT NULL DEFAULT 'ELIGIBLE',
        ineligibleReason VARCHAR(16) NULL,
        rollNote VARCHAR(300) NULL,
        castAt DATETIME(3) NULL,
        castByUserId BIGINT UNSIGNED NULL,
        castChannel VARCHAR(6) NULL,
        onBehalfOfVoterId BIGINT UNSIGNED NULL,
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
        UNIQUE KEY uq_ev_election_voter (electionId, voterKey),
        KEY ix_ev_state (electionId, state),
        KEY ix_ev_user (societyId, userId),
        KEY ix_ev_unit (electionId, unitId),
        CONSTRAINT fk_ev_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_election FOREIGN KEY (electionId) REFERENCES elections (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_cast_by FOREIGN KEY (castByUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_behalf FOREIGN KEY (onBehalfOfVoterId) REFERENCES election_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_holder FOREIGN KEY (proxyHolderVoterId) REFERENCES election_votes (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_verified_by FOREIGN KEY (proxyVerifiedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ev_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ev_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ev_key CHECK (REGEXP_LIKE(voterKey, '^[UP][0-9]{1,19}$', 'c')),
        CONSTRAINT ck_ev_as CHECK (eligibleAs IN ('OWNER','TENANT')),
        CONSTRAINT ck_ev_state CHECK (state IN ('ELIGIBLE','INELIGIBLE','VOTED','REMOVED')),
        CONSTRAINT ck_ev_reason CHECK (ineligibleReason IS NULL OR ineligibleReason IN ('DUES','NO_LOGIN','OWNERSHIP_ENDED','OFFICER_REMOVED')),
        CONSTRAINT ck_ev_reason_req CHECK (state NOT IN ('INELIGIBLE','REMOVED') OR ineligibleReason IS NOT NULL),
        CONSTRAINT ck_ev_channel CHECK (castChannel IS NULL OR castChannel IN ('SELF','PROXY')),
        CONSTRAINT ck_ev_proxy_status CHECK (proxyStatus IN ('NONE','PENDING_VERIFICATION','VERIFIED','REJECTED','VOID')),
        CONSTRAINT ck_ev_proxy CHECK (proxyStatus = 'NONE' OR proxyHolderVoterId IS NOT NULL),
        CONSTRAINT ck_ev_cast CHECK ((state = 'VOTED') = (castAt IS NOT NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await trigger(`
      CREATE TRIGGER trg_ev_no_unvote BEFORE UPDATE ON election_votes FOR EACH ROW
      BEGIN
        IF OLD.state = 'VOTED' AND (NEW.state <> 'VOTED' OR NEW.castAt IS NULL) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'election_votes: a ballot cannot be undone';
        END IF;
      END`);
    await trigger(`
      CREATE TRIGGER trg_ev_no_delete BEFORE DELETE ON election_votes FOR EACH ROW
      BEGIN
        IF OLD.state = 'VOTED' AND COALESCE(@governance_purge, 0) <> 1 THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'election_votes: a VOTED roll row cannot be deleted';
        END IF;
      END`);
  },
  async down(qi) {
    for (const t of ['trg_ev_no_unvote', 'trg_ev_no_delete'])
      await qi.sequelize.query(`DROP TRIGGER IF EXISTS ${t}`);
    await qi.sequelize.query('DROP TABLE IF EXISTS election_votes');
  },
};
