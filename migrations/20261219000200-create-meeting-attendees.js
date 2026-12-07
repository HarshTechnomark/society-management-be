'use strict';
/**
 * Module 22 section 7.2: `meeting_attendees` (invitees, RSVP, attendance, meeting proxies). `quorumUnitKey` (generated) backs
 * `uq_ma_quorum_unit`: one counting row per unit (BR-22-16). Versioned. Prefix `ma`. `attendanceSource` also allows 'PROXY' (BR-22-21 sets it;
 * the 7.2 CHECK list omits it, README deviation).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE meeting_attendees (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        meetingId BIGINT UNSIGNED NOT NULL,
        userId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NULL,
        personName VARCHAR(150) NOT NULL,
        capacity VARCHAR(12) NOT NULL,
        hasVote TINYINT(1) NOT NULL DEFAULT 1,
        rsvp VARCHAR(8) NOT NULL DEFAULT 'PENDING',
        rsvpAt DATETIME(3) NULL,
        attendance VARCHAR(12) NOT NULL DEFAULT 'NOT_MARKED',
        attendanceMode VARCHAR(10) NULL,
        attendanceSource VARCHAR(12) NULL,
        checkedInAt DATETIME(3) NULL,
        countsForQuorum TINYINT(1) NOT NULL DEFAULT 0,
        quorumUnitKey BIGINT UNSIGNED GENERATED ALWAYS AS (IF(countsForQuorum = 1 AND unitId IS NOT NULL, unitId, NULL)) STORED,
        proxyStatus VARCHAR(22) NOT NULL DEFAULT 'NONE',
        proxyHolderAttendeeId BIGINT UNSIGNED NULL,
        proxyFileId BIGINT UNSIGNED NULL,
        proxySubmittedAt DATETIME(3) NULL,
        proxyVerifiedAt DATETIME(3) NULL,
        proxyVerifiedBy BIGINT UNSIGNED NULL,
        proxyRejectReason VARCHAR(300) NULL,
        reminderMask TINYINT UNSIGNED NOT NULL DEFAULT 0,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ma_meeting_user (meetingId, userId),
        UNIQUE KEY uq_ma_quorum_unit (meetingId, quorumUnitKey),
        KEY ix_ma_unit (meetingId, unitId),
        KEY ix_ma_user (societyId, userId),
        CONSTRAINT fk_ma_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_meeting FOREIGN KEY (meetingId) REFERENCES meetings (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_holder FOREIGN KEY (proxyHolderAttendeeId) REFERENCES meeting_attendees (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_verified_by FOREIGN KEY (proxyVerifiedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ma_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ma_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ma_capacity CHECK (capacity IN ('COMMITTEE','OWNER','CO_OWNER','TENANT','INVITEE','AUDITOR')),
        CONSTRAINT ck_ma_rsvp CHECK (rsvp IN ('PENDING','YES','NO','MAYBE')),
        CONSTRAINT ck_ma_attendance CHECK (attendance IN ('NOT_MARKED','PRESENT','ABSENT','APOLOGY')),
        CONSTRAINT ck_ma_mode CHECK (attendanceMode IS NULL OR attendanceMode IN ('IN_PERSON','ONLINE','PROXY')),
        CONSTRAINT ck_ma_source CHECK (attendanceSource IS NULL OR attendanceSource IN ('MANUAL','QR','ONLINE_JOIN','PROXY')),
        CONSTRAINT ck_ma_proxy_status CHECK (proxyStatus IN ('NONE','PENDING_VERIFICATION','VERIFIED','REJECTED','VOID')),
        CONSTRAINT ck_ma_reminder CHECK (reminderMask <= 7),
        CONSTRAINT ck_ma_proxy CHECK (proxyStatus = 'NONE' OR proxyHolderAttendeeId IS NOT NULL),
        CONSTRAINT ck_ma_novote_quorum CHECK (hasVote = 1 OR countsForQuorum = 0),
        CONSTRAINT ck_ma_quorum_present CHECK (countsForQuorum = 0 OR attendance = 'PRESENT')
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS meeting_attendees');
  },
};
