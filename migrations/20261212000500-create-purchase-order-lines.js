'use strict';
/** Module 21 section 7.4: `purchase_order_lines`. Not versioned (replaced as a whole under the PO's version). Prefix `pol`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE purchase_order_lines (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        purchaseOrderId BIGINT UNSIGNED NOT NULL,
        lineNo TINYINT UNSIGNED NOT NULL,
        itemType VARCHAR(8) NOT NULL,
        description VARCHAR(300) NOT NULL,
        hsnSac VARCHAR(8) NULL,
        uom VARCHAR(6) NOT NULL,
        quantityMilli BIGINT NOT NULL,
        ratePaise BIGINT NOT NULL,
        gstRatePct DECIMAL(9,4) NOT NULL DEFAULT 0.0000,
        taxableValuePaise BIGINT NOT NULL,
        cgstPaise BIGINT NOT NULL DEFAULT 0,
        sgstPaise BIGINT NOT NULL DEFAULT 0,
        igstPaise BIGINT NOT NULL DEFAULT 0,
        lineTotalPaise BIGINT NOT NULL,
        receivedQtyMilli BIGINT NOT NULL DEFAULT 0,
        assetId BIGINT UNSIGNED NULL,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_pol_line (purchaseOrderId, lineNo),
        KEY ix_pol_society (societyId, purchaseOrderId),
        KEY ix_pol_asset (assetId),
        CONSTRAINT fk_pol_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pol_po FOREIGN KEY (purchaseOrderId) REFERENCES purchase_orders (id) ON DELETE CASCADE,
        CONSTRAINT fk_pol_asset FOREIGN KEY (assetId) REFERENCES assets (id) ON DELETE RESTRICT,
        CONSTRAINT fk_pol_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_pol_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_pol_line_no CHECK (lineNo BETWEEN 1 AND 50),
        CONSTRAINT ck_pol_item_type CHECK (itemType IN ('GOODS','SERVICE')),
        CONSTRAINT ck_pol_uom CHECK (uom IN ('NOS','KG','LTR','MTR','SQFT','SQM','HOUR','DAY','MONTH','JOB','SET','BOX')),
        CONSTRAINT ck_pol_hsn CHECK (hsnSac IS NULL OR REGEXP_LIKE(hsnSac, '^[0-9]{4,8}$')),
        CONSTRAINT ck_pol_qty CHECK (quantityMilli BETWEEN 1 AND 1000000000),
        CONSTRAINT ck_pol_rate CHECK (ratePaise BETWEEN 0 AND 10000000000),
        CONSTRAINT ck_pol_gst_rate CHECK (gstRatePct IN (0, 0.25, 3, 5, 12, 18, 28, 40)),
        CONSTRAINT ck_pol_total CHECK (lineTotalPaise = taxableValuePaise + cgstPaise + sgstPaise + igstPaise),
        CONSTRAINT ck_pol_received CHECK (receivedQtyMilli BETWEEN 0 AND quantityMilli)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS purchase_order_lines');
  },
};
