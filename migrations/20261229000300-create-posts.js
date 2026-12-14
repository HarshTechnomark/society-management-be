'use strict';
/**
 * Module 26 section 7.3: `posts` (feed posts, group posts and event gallery posts). Paranoid; `body` is stored already filtered and
 * masked (BR-26-12, 13). FULLTEXT ngram on `body` for search. Prefix `posts`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE posts (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        groupId BIGINT UNSIGNED NULL,
        eventId BIGINT UNSIGNED NULL,
        kind VARCHAR(11) NOT NULL DEFAULT 'POST',
        category VARCHAR(14) NOT NULL DEFAULT 'GENERAL',
        authorUserId BIGINT UNSIGNED NOT NULL,
        authorUnitId BIGINT UNSIGNED NOT NULL,
        body VARCHAR(2000) NOT NULL DEFAULT '',
        photoFileIds JSON NOT NULL DEFAULT (JSON_ARRAY()),
        filterFlags JSON NOT NULL DEFAULT (JSON_ARRAY()),
        status VARCHAR(14) NOT NULL,
        statusReason VARCHAR(14) NULL,
        moderatedBy BIGINT UNSIGNED NULL,
        moderatedAt DATETIME(3) NULL,
        moderationNote VARCHAR(300) NULL,
        isPinned TINYINT(1) NOT NULL DEFAULT 0,
        pinnedAt DATETIME(3) NULL,
        pinnedBy BIGINT UNSIGNED NULL,
        commentsLocked TINYINT(1) NOT NULL DEFAULT 0,
        notifyOnComments TINYINT(1) NOT NULL DEFAULT 1,
        commentCount INT UNSIGNED NOT NULL DEFAULT 0,
        reactionCount INT UNSIGNED NOT NULL DEFAULT 0,
        openReportCount INT UNSIGNED NOT NULL DEFAULT 0,
        publishedAt DATETIME(3) NULL,
        editedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        KEY ix_posts_feed (societyId, groupId, kind, status, publishedAt, id),
        KEY ix_posts_author (societyId, authorUserId, createdAt),
        KEY ix_posts_event (eventId, status, id),
        KEY ix_posts_pinned (societyId, isPinned, pinnedAt),
        KEY ix_posts_status (societyId, status, updatedAt),
        KEY ix_posts_unit (authorUnitId),
        FULLTEXT KEY ft_posts_body (body) WITH PARSER ngram,
        CONSTRAINT fk_posts_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_posts_group FOREIGN KEY (groupId) REFERENCES \`groups\` (id) ON DELETE RESTRICT,
        CONSTRAINT fk_posts_event FOREIGN KEY (eventId) REFERENCES events (id) ON DELETE RESTRICT,
        CONSTRAINT fk_posts_author FOREIGN KEY (authorUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_posts_author_unit FOREIGN KEY (authorUnitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_posts_moderated_by FOREIGN KEY (moderatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_posts_pinned_by FOREIGN KEY (pinnedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_posts_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_posts_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_posts_kind CHECK (kind IN ('POST','EVENT_PHOTO')),
        CONSTRAINT ck_posts_category CHECK (category IN ('GENERAL','RECOMMENDATION','SAFETY_ALERT','CELEBRATION')),
        CONSTRAINT ck_posts_status CHECK (status IN ('PENDING_REVIEW','PUBLISHED','HIDDEN','REMOVED','DELETED')),
        CONSTRAINT ck_posts_reason CHECK (statusReason IS NULL OR statusReason IN ('REPORTS','MODERATOR','SOCIETY_WORD','APPROVAL_MODE','FIRST_POSTS','AUTHOR_EDIT')),
        CONSTRAINT ck_posts_event CHECK ((kind = 'EVENT_PHOTO') = (eventId IS NOT NULL)),
        CONSTRAINT ck_posts_pin CHECK (isPinned = 0 OR (groupId IS NULL AND kind = 'POST')),
        CONSTRAINT ck_posts_photos CHECK (JSON_TYPE(photoFileIds) = 'ARRAY' AND JSON_LENGTH(photoFileIds) <= 6),
        CONSTRAINT ck_posts_flags CHECK (JSON_TYPE(filterFlags) = 'ARRAY'),
        CONSTRAINT ck_posts_group_event CHECK (eventId IS NULL OR groupId IS NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS posts');
  },
};
