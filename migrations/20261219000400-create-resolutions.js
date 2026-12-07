'use strict';
/**
 * Module 22 section 7.4: `resolutions` (the numbered register). Never deleted by a person; `fk_res_poll` is added by the `polls` migration.
 * Versioned. Prefix `res`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE resolutions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        meetingId BIGINT UNSIGNED NOT NULL,
        agendaItemId BIGINT UNSIGNED NULL,
        resolutionNo VARCHAR(30) NOT NULL,
        resolutionKind VARCHAR(8) NOT NULL,
        text VARCHAR(4000) NOT NULL,
        proposerAttendeeId BIGINT UNSIGNED NULL,
        seconderAttendeeId BIGINT UNSIGNED NULL,
        voteSource VARCHAR(6) NOT NULL DEFAULT 'MANUAL',
        pollId BIGINT UNSIGNED NULL,
        votesFor INT UNSIGNED NOT NULL DEFAULT 0,
        votesAgainst INT UNSIGNED NOT NULL DEFAULT 0,
        votesAbstain INT UNSIGNED NOT NULL DEFAULT 0,
        votingPresent INT UNSIGNED NOT NULL DEFAULT 0,
        castingVote VARCHAR(7) NULL,
        status VARCHAR(10) NOT NULL,
        withdrawReason VARCHAR(300) NULL,
        decidedAt DATETIME(3) NOT NULL,
        linkedEntityType VARCHAR(20) NULL,
        linkedEntityId BIGINT UNSIGNED NULL,
        amountPaise BIGINT NULL,
        isLocked TINYINT(1) NOT NULL DEFAULT 0,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_res_no (societyId, resolutionNo),
        KEY ix_res_meeting (meetingId, decidedAt),
        KEY ix_res_link (societyId, linkedEntityType, linkedEntityId),
        KEY ix_res_status (societyId, status, decidedAt),
        KEY ix_res_item (agendaItemId),
        CONSTRAINT fk_res_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_res_meeting FOREIGN KEY (meetingId) REFERENCES meetings (id) ON DELETE RESTRICT,
        CONSTRAINT fk_res_item FOREIGN KEY (agendaItemId) REFERENCES agenda_items (id) ON DELETE RESTRICT,
        CONSTRAINT fk_res_proposer FOREIGN KEY (proposerAttendeeId) REFERENCES meeting_attendees (id) ON DELETE RESTRICT,
        CONSTRAINT fk_res_seconder FOREIGN KEY (seconderAttendeeId) REFERENCES meeting_attendees (id) ON DELETE RESTRICT,
        CONSTRAINT fk_res_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_res_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_res_kind CHECK (resolutionKind IN ('ORDINARY','SPECIAL')),
        CONSTRAINT ck_res_source CHECK (voteSource IN ('MANUAL','POLL')),
        CONSTRAINT ck_res_casting CHECK (castingVote IS NULL OR castingVote IN ('FOR','AGAINST')),
        CONSTRAINT ck_res_status CHECK (status IN ('PASSED','FAILED','WITHDRAWN')),
        CONSTRAINT ck_res_link_type CHECK (linkedEntityType IS NULL OR linkedEntityType IN ('EXPENSE','PURCHASE_ORDER','COLLECTION','APPROVAL_REQUEST','BILLING_RULE','OTHER')),
        CONSTRAINT ck_res_amount CHECK (amountPaise IS NULL OR amountPaise BETWEEN 0 AND 10000000000000),
        CONSTRAINT ck_res_votes CHECK (votesFor + votesAgainst + votesAbstain <= votingPresent OR voteSource = 'POLL'),
        CONSTRAINT ck_res_sides CHECK (proposerAttendeeId IS NULL OR seconderAttendeeId IS NULL OR proposerAttendeeId <> seconderAttendeeId),
        CONSTRAINT ck_res_poll CHECK (voteSource = 'MANUAL' OR pollId IS NOT NULL),
        CONSTRAINT ck_res_withdraw CHECK (status <> 'WITHDRAWN' OR withdrawReason IS NOT NULL),
        CONSTRAINT ck_res_link CHECK ((linkedEntityType IS NULL) = (linkedEntityId IS NULL))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS resolutions');
  },
};
