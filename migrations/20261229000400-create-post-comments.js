'use strict';
/**
 * Module 26 section 7.4: `post_comments` (comments with one reply level; the depth rule is a service rule, BR 8.6). Not editable, so no
 * `version`; status changes lock the row. Paranoid. Prefix `comments`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE post_comments (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        postId BIGINT UNSIGNED NOT NULL,
        parentCommentId BIGINT UNSIGNED NULL,
        authorUserId BIGINT UNSIGNED NOT NULL,
        authorUnitId BIGINT UNSIGNED NOT NULL,
        body VARCHAR(1000) NOT NULL,
        filterFlags JSON NOT NULL DEFAULT (JSON_ARRAY()),
        status VARCHAR(14) NOT NULL,
        statusReason VARCHAR(14) NULL,
        moderatedBy BIGINT UNSIGNED NULL,
        moderatedAt DATETIME(3) NULL,
        moderationNote VARCHAR(300) NULL,
        replyCount INT UNSIGNED NOT NULL DEFAULT 0,
        reactionCount INT UNSIGNED NOT NULL DEFAULT 0,
        openReportCount INT UNSIGNED NOT NULL DEFAULT 0,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        KEY ix_comments_post (postId, status, id),
        KEY ix_comments_parent (parentCommentId, id),
        KEY ix_comments_author (societyId, authorUserId, createdAt),
        KEY ix_comments_status (societyId, status, updatedAt),
        KEY ix_comments_unit (authorUnitId),
        CONSTRAINT fk_comments_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_comments_post FOREIGN KEY (postId) REFERENCES posts (id) ON DELETE CASCADE,
        CONSTRAINT fk_comments_parent FOREIGN KEY (parentCommentId) REFERENCES post_comments (id) ON DELETE CASCADE,
        CONSTRAINT fk_comments_author FOREIGN KEY (authorUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_comments_author_unit FOREIGN KEY (authorUnitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_comments_moderated_by FOREIGN KEY (moderatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_comments_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_comments_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_comments_status CHECK (status IN ('PENDING_REVIEW','PUBLISHED','HIDDEN','REMOVED','DELETED')),
        CONSTRAINT ck_comments_reason CHECK (statusReason IS NULL OR statusReason IN ('REPORTS','MODERATOR','SOCIETY_WORD')),
        CONSTRAINT ck_comments_flags CHECK (JSON_TYPE(filterFlags) = 'ARRAY'),
        CONSTRAINT ck_comments_body CHECK (CHAR_LENGTH(body) BETWEEN 1 AND 1000)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS post_comments');
  },
};
