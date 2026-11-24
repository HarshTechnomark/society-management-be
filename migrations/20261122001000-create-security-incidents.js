'use strict';
/** Module 17 section 7.10: `security_incidents`. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE security_incidents (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        title VARCHAR(150) NOT NULL,
        category VARCHAR(20) NOT NULL,
        severity VARCHAR(10) NOT NULL DEFAULT 'MEDIUM',
        description TEXT NOT NULL,
        occurredAt DATETIME(3) NOT NULL,
        locationNodeId BIGINT UNSIGNED NULL,
        locationText VARCHAR(150) NULL,
        involvedUnitIds JSON NOT NULL DEFAULT (JSON_ARRAY()),
        source VARCHAR(10) NOT NULL,
        sosAlertId BIGINT UNSIGNED NULL,
        status VARCHAR(14) NOT NULL DEFAULT 'OPEN',
        reportedByUserId BIGINT UNSIGNED NOT NULL,
        assignedToUserId BIGINT UNSIGNED NULL,
        actionNote VARCHAR(2000) NULL,
        closedAt DATETIME(3) NULL,
        closedBy BIGINT UNSIGNED NULL,
        closureNote VARCHAR(1000) NULL,
        helpdeskTicketId BIGINT UNSIGNED NULL,
        clientEventId CHAR(36) NULL,
        deviceRecordedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_incident_client_event (societyId, clientEventId),
        KEY ix_incident_status (societyId, status, occurredAt),
        KEY ix_incident_severity (societyId, severity, createdAt),
        KEY ix_incident_sos (sosAlertId),
        KEY ix_incident_node (locationNodeId),
        KEY ix_incident_ticket (helpdeskTicketId),
        CONSTRAINT fk_incident_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_incident_node FOREIGN KEY (locationNodeId) REFERENCES location_nodes (id) ON DELETE RESTRICT,
        CONSTRAINT ck_incident_category CHECK (category IN ('THEFT','TRESPASS','FIGHT','DAMAGE','FIRE','MEDICAL','SUSPICIOUS_ACTIVITY','LOST_FOUND','SAFETY_HAZARD','OTHER')),
        CONSTRAINT ck_incident_severity CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
        CONSTRAINT ck_incident_source CHECK (source IN ('GUARD','ADMIN','SOS','PATROL')),
        CONSTRAINT ck_incident_status CHECK (status IN ('OPEN','UNDER_REVIEW','ACTION_TAKEN','CLOSED'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS security_incidents');
  },
};
