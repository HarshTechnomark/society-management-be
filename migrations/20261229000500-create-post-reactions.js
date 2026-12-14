'use strict';
/**
 * Module 26 section 7.5: `post_reactions` (one reaction per user per post or comment; hard delete on removal).
 * Deviation: MySQL refuses a STORED generated column whose base columns carry an FK with ON DELETE CASCADE, so `targetKey` is a plain
 * column filled by the model (`beforeValidate`) and pinned to the spec formula by `ck_reactions_key`; the unique key is unchanged.
 * Prefix `reactions`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE post_reactions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        postId BIGINT UNSIGNED NULL,
        commentId BIGINT UNSIGNED NULL,
        targetKey VARCHAR(22) NOT NULL,
        userId BIGINT UNSIGNED NOT NULL,
        reaction VARCHAR(9) NOT NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_reactions_target_user (targetKey, userId),
        KEY ix_reactions_post (postId, reaction),
        KEY ix_reactions_comment (commentId, reaction),
        KEY ix_reactions_user (userId),
        KEY ix_reactions_society (societyId, createdAt),
        CONSTRAINT fk_reactions_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_reactions_post FOREIGN KEY (postId) REFERENCES posts (id) ON DELETE CASCADE,
        CONSTRAINT fk_reactions_comment FOREIGN KEY (commentId) REFERENCES post_comments (id) ON DELETE CASCADE,
        CONSTRAINT fk_reactions_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE CASCADE,
        CONSTRAINT ck_reactions_value CHECK (reaction IN ('LIKE','LOVE','CELEBRATE','THANKS','SUPPORT')),
        CONSTRAINT ck_reactions_target CHECK ((postId IS NULL) <> (commentId IS NULL)),
        CONSTRAINT ck_reactions_key CHECK (targetKey = IF(commentId IS NULL, CONCAT('P', postId), CONCAT('C', commentId)))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS post_reactions');
  },
};
