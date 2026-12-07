'use strict';
/**
 * Module 23 part 23.3 (README D20): `ck_sc_issued` required a certificate number and issue date for every status but DRAFT and
 * PENDING_APPROVAL, so a discarded draft (BR-23-37, 6.3 DRAFT → CANCELLED) and a draft cancelled by an ownership transfer (BR-23-41) could
 * not be stored. CANCELLED rows without a number are now allowed; every other issued status still needs both.
 */
const OLD = "status IN ('DRAFT','PENDING_APPROVAL') OR (certificateNo IS NOT NULL AND issueDate IS NOT NULL)";
const NEW =
  "status IN ('DRAFT','PENDING_APPROVAL') OR (status = 'CANCELLED' AND certificateNo IS NULL) OR (certificateNo IS NOT NULL AND issueDate IS NOT NULL)";

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE share_certificates DROP CHECK ck_sc_issued');
    await queryInterface.sequelize.query(
      `ALTER TABLE share_certificates ADD CONSTRAINT ck_sc_issued CHECK (${NEW})`,
    );
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE share_certificates DROP CHECK ck_sc_issued');
    await queryInterface.sequelize.query(
      `ALTER TABLE share_certificates ADD CONSTRAINT ck_sc_issued CHECK (${OLD})`,
    );
  },
};
