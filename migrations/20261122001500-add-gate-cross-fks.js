'use strict';
/**
 * Module 17 step 15 (section 7): the cross foreign keys. `security_incidents.sosAlertId` and `sos_alerts.incidentId` point at each other;
 * `security_incidents.helpdeskTicketId` references module 15's `tickets`; `fk_emergency_sos` is module 16's column that module 17 keys
 * because 17 builds after 16.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(
      'ALTER TABLE security_incidents ADD CONSTRAINT fk_incident_sos FOREIGN KEY (sosAlertId) REFERENCES sos_alerts (id) ON DELETE RESTRICT, ADD CONSTRAINT fk_incident_ticket FOREIGN KEY (helpdeskTicketId) REFERENCES tickets (id) ON DELETE SET NULL',
    );
    await qi.sequelize.query(
      'ALTER TABLE sos_alerts ADD CONSTRAINT fk_sos_incident FOREIGN KEY (incidentId) REFERENCES security_incidents (id) ON DELETE SET NULL',
    );
    await qi.sequelize.query(
      'ALTER TABLE emergency_broadcasts ADD CONSTRAINT fk_emergency_sos FOREIGN KEY (sosAlertId) REFERENCES sos_alerts (id) ON DELETE SET NULL',
    );
  },
  async down(qi) {
    await qi.sequelize.query('ALTER TABLE emergency_broadcasts DROP FOREIGN KEY fk_emergency_sos');
    await qi.sequelize.query('ALTER TABLE sos_alerts DROP FOREIGN KEY fk_sos_incident');
    await qi.sequelize.query(
      'ALTER TABLE security_incidents DROP FOREIGN KEY fk_incident_sos, DROP FOREIGN KEY fk_incident_ticket',
    );
  },
};
