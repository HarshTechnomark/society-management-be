'use strict';
/**
 * Module 21 cross FKs added after every table exists: `assets.purchaseOrderId → purchase_orders` (RESTRICT; PO lines reference assets, so
 * purchase_orders is created after assets) and module 20's `society_staff.vendorId → vendors` (`fk_society_staff_vendor`, RESTRICT, BR-20-5,
 * section 16 step 1). Module 13's `expenses.vendorId` / `vendorBillId` stay plain ids (see the module README, deviations).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(
      'ALTER TABLE assets ADD CONSTRAINT fk_ast_po FOREIGN KEY (purchaseOrderId) REFERENCES purchase_orders (id) ON DELETE RESTRICT',
    );
    await qi.sequelize.query(
      'ALTER TABLE society_staff ADD CONSTRAINT fk_society_staff_vendor FOREIGN KEY (vendorId) REFERENCES vendors (id) ON DELETE RESTRICT',
    );
  },
  async down(qi) {
    await qi.sequelize.query('ALTER TABLE society_staff DROP FOREIGN KEY fk_society_staff_vendor');
    await qi.sequelize.query('ALTER TABLE assets DROP FOREIGN KEY fk_ast_po');
  },
};
