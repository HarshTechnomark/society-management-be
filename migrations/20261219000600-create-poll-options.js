'use strict';
/**
 * Module 22 section 7.6: `poll_options`. `voteCount` IS the ballot content (a counter, never a row per ballot, BR-22-74). No version,
 * createdBy or updatedBy. Spec names `uq_po_*`, `fk_po_poll`, `trg_po_counter_guard`; other constraints use `pop` (`po` is taken by
 * `payment_orders`).
 * Trigger (BR-22-77): a counter change needs the poll OPEN; a decrease is refused for anonymous or formal polls. Like module 13, a server that
 * refuses triggers without SUPER (binary log on) skips them with a warning; the services enforce the same rules.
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
          'WARN poll_options trigger skipped: set log_bin_trust_function_creators=1 and re-run it\n',
        );
      }
    };
    await q(`
      CREATE TABLE poll_options (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        pollId BIGINT UNSIGNED NOT NULL,
        seq TINYINT UNSIGNED NOT NULL,
        label VARCHAR(200) NOT NULL,
        labelKey VARCHAR(200) NOT NULL,
        isAbstain TINYINT(1) NOT NULL DEFAULT 0,
        isPassOption TINYINT(1) NOT NULL DEFAULT 0,
        voteCount INT UNSIGNED NOT NULL DEFAULT 0,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_po_label (pollId, labelKey),
        UNIQUE KEY uq_po_seq (pollId, seq),
        CONSTRAINT fk_pop_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_po_poll FOREIGN KEY (pollId) REFERENCES polls (id) ON DELETE RESTRICT,
        CONSTRAINT ck_pop_seq CHECK (seq BETWEEN 1 AND 20),
        CONSTRAINT ck_pop_abstain_pass CHECK (isAbstain = 0 OR isPassOption = 0)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
    await trigger(`
      CREATE TRIGGER trg_po_counter_guard BEFORE UPDATE ON poll_options FOR EACH ROW
      BEGIN
        DECLARE pStatus VARCHAR(14);
        DECLARE pAnon TINYINT;
        DECLARE pKind VARCHAR(8);
        IF NEW.voteCount <> OLD.voteCount THEN
          SELECT status, isAnonymous, pollKind INTO pStatus, pAnon, pKind FROM polls WHERE id = OLD.pollId;
          IF pStatus IS NULL OR pStatus <> 'OPEN' THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'poll_options: counters change only while the poll is OPEN';
          END IF;
          IF NEW.voteCount < OLD.voteCount AND (pAnon = 1 OR pKind = 'FORMAL') THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'poll_options: counters of an anonymous or formal poll never decrease';
          END IF;
        END IF;
      END`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TRIGGER IF EXISTS trg_po_counter_guard');
    await qi.sequelize.query('DROP TABLE IF EXISTS poll_options');
  },
};
