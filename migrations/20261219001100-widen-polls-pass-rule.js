'use strict';
/**
 * Module 22 part 22.3: `polls.passRule` is VARCHAR(14) in 7.5 but `SIMPLE_MAJORITY` has 15 characters (README deviation D2, same kind as
 * the other widened enum columns). Widen to VARCHAR(15); the CHECK `ck_poll_pass` is unchanged.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query("ALTER TABLE polls MODIFY passRule VARCHAR(15) NOT NULL DEFAULT 'NONE'");
  },
  async down(qi) {
    await qi.sequelize.query("ALTER TABLE polls MODIFY passRule VARCHAR(14) NOT NULL DEFAULT 'NONE'");
  },
};
