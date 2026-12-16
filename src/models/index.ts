import { Op, Sequelize } from 'sequelize';
import { env } from '../lib/env';
import { User } from './user.model';
import { Session } from './session.model';
import { AuthOtp } from './auth-otp.model';
import { AuthToken } from './auth-token.model';
import { UserRecoveryCode } from './user-recovery-code.model';
import { UserPasskey } from './user-passkey.model';
import { AuthLockout } from './auth-lockout.model';
import { AuditLog } from './audit-log.model';
import { Organization } from './organization.model';
import { Society } from './society.model';
import { Permission } from './permission.model';
import { Role } from './role.model';
import { RolePermission } from './role-permission.model';
import { SocietyMember } from './society-member.model';
import { MemberGrant } from './member-grant.model';
import { Invitation } from './invitation.model';
import { IdempotencyKey } from './idempotency-key.model';
import { Plan } from './plan.model';
import { PlanVersion } from './plan-version.model';
import { PlanEntitlement } from './plan-entitlement.model';
import { Addon } from './addon.model';
import { Subscription } from './subscription.model';
import { SubscriptionAddon } from './subscription-addon.model';
import { EntitlementOverride } from './entitlement-override.model';
import { FeatureFlag } from './feature-flag.model';
import { FeatureFlagOverride } from './feature-flag-override.model';
import { UsageCounter } from './usage-counter.model';
import { SocietyLifecycleEvent } from './society-lifecycle-event.model';
import { SupportAccessGrant } from './support-access-grant.model';
import { SocietyNote } from './society-note.model';
import { DataExport } from './data-export.model';
import { NumberSequence } from './number-sequence.model';
import { PlatformInvoice } from './platform-invoice.model';
import { PlatformInvoiceLine } from './platform-invoice-line.model';
import { PlatformPayment } from './platform-payment.model';
import { PlatformCredit } from './platform-credit.model';
import { DunningEvent } from './dunning-event.model';
import { PlatformSetting } from './platform-setting.model';
import { PlatformTicket } from './platform-ticket.model';
import { PlatformTicketMessage } from './platform-ticket-message.model';
import { ServiceProvider } from './service-provider.model';
import { Incident } from './incident.model';
import { PlatformNotification } from './platform-notification.model';
import { Building } from './building.model';
import { Unit } from './unit.model';
import { SocietySetting } from './society-setting.model';
import { OnboardingStep } from './onboarding-step.model';
import { Holiday } from './holiday.model';
import { LocationNode } from './location-node.model';
import { Resident } from './resident.model';
import { UnitResident } from './unit-resident.model';
import { Tenancy } from './tenancy.model';
import { ResidentDocument } from './resident-document.model';
import { JoinRequest } from './join-request.model';
import { MoveRequest } from './move-request.model';
import { RenovationPermit } from './renovation-permit.model';
import { OwnershipTransfer } from './ownership-transfer.model';
import { Pet } from './pet.model';
import { EmergencyProfile } from './emergency-profile.model';
import { CommitteeTerm } from './committee-term.model';
import { ChargeHead } from './charge-head.model';
import { BillSplitRule } from './bill-split-rule.model';
import { BillingRule } from './billing-rule.model';
import { BillingRuleVersion } from './billing-rule-version.model';
import { LateFeePolicy } from './late-fee-policy.model';
import { BillingRun } from './billing-run.model';
import { Invoice } from './invoice.model';
import { BillingRunItem } from './billing-run-item.model';
import { BillingNote } from './billing-note.model';
import { InvoiceLine } from './invoice-line.model';
import { UnitLedgerEntry } from './unit-ledger-entry.model';
import { OpeningBalance } from './opening-balance.model';
import { PaymentOrder } from './payment-order.model';
import { Payment } from './payment.model';
import { PaymentAllocation } from './payment-allocation.model';
import { Refund } from './refund.model';
import { ApprovalRule } from './approval-rule.model';
import { ApprovalRequest } from './approval-request.model';
import { ApprovalAction } from './approval-action.model';
import { ApprovalDelegation } from './approval-delegation.model';
import { PaymentWebhookEvent } from './payment-webhook-event.model';
import { AutopayMandate } from './autopay-mandate.model';
import { UnitAdvance } from './unit-advance.model';
import { Collection } from './collection.model';
import { CollectionRequest } from './collection-request.model';
import { LedgerAccount } from './ledger-account.model';
import { Fund } from './fund.model';
import { JournalEntry } from './journal-entry.model';
import { JournalLine } from './journal-line.model';
import { SocietyBalance } from './society-balance.model';
import { BalanceHistory } from './balance-history.model';
import { BankAccount } from './bank-account.model';
import { Expense } from './expense.model';
import { Settlement } from './settlement.model';
import { BankStatementImport } from './bank-statement-import.model';
import { BankStatementLine } from './bank-statement-line.model';
import { Deposit } from './deposit.model';
import { SlaPolicy } from './sla-policy.model';
import { TicketCategory } from './ticket-category.model';
import { EscalationRule } from './escalation-rule.model';
import { Ticket } from './ticket.model';
import { TicketComment } from './ticket-comment.model';
import { TicketUpvote } from './ticket-upvote.model';
import { TicketAssignment } from './ticket-assignment.model';
import { Notice } from './notice.model';
import { NoticeReceipt } from './notice-receipt.model';
import { NotificationTemplate } from './notification-template.model';
import { Notification } from './notification.model';
import { InboxItem } from './inbox-item.model';
import { NotificationPreference } from './notification-preference.model';
import { PushSubscription } from './push-subscription.model';
import { EmergencyBroadcast } from './emergency-broadcast.model';
import { EmergencyResponse } from './emergency-response.model';
import { Survey } from './survey.model';
import { SurveyQuestion } from './survey-question.model';
import { SurveyResponse } from './survey-response.model';
import { Visitor } from './visitor.model';
import { VisitorPass } from './visitor-pass.model';
import { GuardDevice } from './guard-device.model';
import { BlacklistEntry } from './blacklist-entry.model';
import { VisitorEntry } from './visitor-entry.model';
import { Delivery } from './delivery.model';
import { GuardShift } from './guard-shift.model';
import { PatrolCheckpoint } from './patrol-checkpoint.model';
import { PatrolRound } from './patrol-round.model';
import { SecurityIncident } from './security-incident.model';
import { PatrolScan } from './patrol-scan.model';
import { SosAlert } from './sos-alert.model';
import { AccessCard } from './access-card.model';
import { KeyRegisterEntry } from './key-register-entry.model';
import { Amenity } from './amenity.model';
import { AmenityRule } from './amenity-rule.model';
import { AmenityBlackout } from './amenity-blackout.model';
import { Booking } from './booking.model';
import { ParkingSlot } from './parking-slot.model';
import { SlotAllotment } from './slot-allotment.model';
import { Vehicle } from './vehicle.model';
import { VehicleSticker } from './vehicle-sticker.model';
import { ParkingViolation } from './parking-violation.model';
import { ParkingWaitlist } from './parking-waitlist.model';
import { SocietyStaff } from './society-staff.model';
import { StaffShift } from './staff-shift.model';
import { DomesticHelp } from './domestic-help.model';
import { DomesticHelpUnit } from './domestic-help-unit.model';
import { StaffAttendance } from './staff-attendance.model';
import { StaffVerification } from './staff-verification.model';
import { Vendor } from './vendor.model';
import { VendorContract } from './vendor-contract.model';
import { Asset } from './asset.model';
import { PurchaseOrder } from './purchase-order.model';
import { PurchaseOrderLine } from './purchase-order-line.model';
import { VendorBill } from './vendor-bill.model';
import { MaintenanceSchedule } from './maintenance-schedule.model';
import { WorkOrder } from './work-order.model';
import { UtilityMeter } from './utility-meter.model';
import { UtilityReading } from './utility-reading.model';
import { Meeting } from './meeting.model';
import { MeetingAttendee } from './meeting-attendee.model';
import { AgendaItem } from './agenda-item.model';
import { Resolution } from './resolution.model';
import { Poll } from './poll.model';
import { PollOption } from './poll-option.model';
import { PollVote } from './poll-vote.model';
import { Election } from './election.model';
import { ElectionVote } from './election-vote.model';
import { ElectionCandidate } from './election-candidate.model';
import { DocumentFolder } from './document-folder.model';
import { Document } from './document.model';
import { DocumentVersion } from './document-version.model';
import { MemberRegisterEntry } from './member-register-entry.model';
import { ShareCertificate } from './share-certificate.model';
import { Nomination } from './nomination.model';
import { ComplianceItem } from './compliance-item.model';
import { ComplianceOccurrence } from './compliance-occurrence.model';
import { SocietyRule } from './society-rule.model';
import { RuleViolation } from './rule-violation.model';
import { CertificateRequest } from './certificate-request.model';
import { DocumentJob } from './document-job.model';
import { SavedReport } from './saved-report.model';
import { ScheduledReport } from './scheduled-report.model';
import { KpiSnapshot } from './kpi-snapshot.model';
import { ResidentPreference } from './resident-preference.model';
import { Group } from './group.model';
import { CommunityEvent } from './community-event.model';
import { Post } from './post.model';
import { PostComment } from './post-comment.model';
import { PostReaction } from './post-reaction.model';
import { PostReport } from './post-report.model';
import { EventRsvp } from './event-rsvp.model';
import { MarketplaceListing } from './marketplace-listing.model';
import { GroupMember } from './group-member.model';
import { LostFoundItem } from './lost-found-item.model';
import { OfflineSyncBatch } from './offline-sync-batch.model';

/** The one Sequelize connection. Each module adds its model file here and calls its `associate`. */
const u = new URL(env().DATABASE_URL);

export const sequelize = new Sequelize(
  u.pathname.replace(/^\//, ''),
  decodeURIComponent(u.username),
  decodeURIComponent(u.password),
  {
    host: u.hostname,
    port: Number(u.port || 3306),
    dialect: 'mysql',
    timezone: '+00:00',
    logging: false,
    pool: { max: 20, min: 0, idle: 10_000, acquire: 30_000 },
    define: { charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci', freezeTableName: true },
  },
);

const models = {
  User,
  Session,
  AuthOtp,
  AuthToken,
  UserRecoveryCode,
  UserPasskey,
  AuthLockout,
  AuditLog,
  Organization,
  Society,
  Permission,
  Role,
  RolePermission,
  SocietyMember,
  MemberGrant,
  Invitation,
  IdempotencyKey,
  Plan,
  PlanVersion,
  PlanEntitlement,
  Addon,
  Subscription,
  SubscriptionAddon,
  EntitlementOverride,
  FeatureFlag,
  FeatureFlagOverride,
  UsageCounter,
  SocietyLifecycleEvent,
  SupportAccessGrant,
  SocietyNote,
  DataExport,
  NumberSequence,
  PlatformInvoice,
  PlatformInvoiceLine,
  PlatformPayment,
  PlatformCredit,
  DunningEvent,
  PlatformSetting,
  PlatformTicket,
  PlatformTicketMessage,
  ServiceProvider,
  Incident,
  PlatformNotification,
  Building,
  Unit,
  SocietySetting,
  OnboardingStep,
  Holiday,
  LocationNode,
  Resident,
  UnitResident,
  Tenancy,
  ResidentDocument,
  JoinRequest,
  MoveRequest,
  RenovationPermit,
  OwnershipTransfer,
  Pet,
  EmergencyProfile,
  CommitteeTerm,
  ChargeHead,
  BillSplitRule,
  BillingRule,
  BillingRuleVersion,
  LateFeePolicy,
  BillingRun,
  Invoice,
  BillingRunItem,
  BillingNote,
  InvoiceLine,
  UnitLedgerEntry,
  OpeningBalance,
  PaymentOrder,
  Payment,
  PaymentAllocation,
  Refund,
  PaymentWebhookEvent,
  AutopayMandate,
  UnitAdvance,
  Collection,
  CollectionRequest,
  LedgerAccount,
  Fund,
  JournalEntry,
  JournalLine,
  SocietyBalance,
  BalanceHistory,
  BankAccount,
  Expense,
  Settlement,
  BankStatementImport,
  BankStatementLine,
  Deposit,
  SlaPolicy,
  TicketCategory,
  EscalationRule,
  Ticket,
  TicketComment,
  TicketUpvote,
  TicketAssignment,
  Notice,
  NoticeReceipt,
  NotificationTemplate,
  Notification,
  InboxItem,
  NotificationPreference,
  PushSubscription,
  EmergencyBroadcast,
  EmergencyResponse,
  Survey,
  SurveyQuestion,
  SurveyResponse,
  Visitor,
  VisitorPass,
  GuardDevice,
  BlacklistEntry,
  VisitorEntry,
  Delivery,
  GuardShift,
  PatrolCheckpoint,
  PatrolRound,
  SecurityIncident,
  PatrolScan,
  SosAlert,
  AccessCard,
  KeyRegisterEntry,
  Amenity,
  AmenityRule,
  AmenityBlackout,
  Booking,
  ParkingSlot,
  SlotAllotment,
  Vehicle,
  VehicleSticker,
  ParkingViolation,
  ParkingWaitlist,
  SocietyStaff,
  StaffShift,
  DomesticHelp,
  DomesticHelpUnit,
  StaffAttendance,
  StaffVerification,
  Vendor,
  VendorContract,
  Asset,
  PurchaseOrder,
  PurchaseOrderLine,
  VendorBill,
  MaintenanceSchedule,
  WorkOrder,
  UtilityMeter,
  UtilityReading,
  Meeting,
  MeetingAttendee,
  AgendaItem,
  Resolution,
  Poll,
  PollOption,
  PollVote,
  Election,
  ElectionVote,
  ElectionCandidate,
  DocumentFolder,
  Document,
  DocumentVersion,
  MemberRegisterEntry,
  ShareCertificate,
  Nomination,
  ComplianceItem,
  ComplianceOccurrence,
  SocietyRule,
  RuleViolation,
  CertificateRequest,
  DocumentJob,
  SavedReport,
  ScheduledReport,
  KpiSnapshot,
  ResidentPreference,
  Group,
  CommunityEvent,
  Post,
  PostComment,
  PostReaction,
  PostReport,
  EventRsvp,
  MarketplaceListing,
  GroupMember,
  LostFoundItem,
  OfflineSyncBatch,
  ApprovalRule,
  ApprovalRequest,
  ApprovalAction,
  ApprovalDelegation,
};
for (const m of Object.values(models)) m.initModel(sequelize);

// Module 02 associations (section 7). Associations to File and Society are added by modules 01 and 05.
User.hasMany(Session, { foreignKey: 'userId' });
User.hasMany(AuthOtp, { foreignKey: 'userId' });
User.hasMany(AuthToken, { foreignKey: 'userId' });
User.hasMany(UserRecoveryCode, { foreignKey: 'userId' });
User.hasMany(UserPasskey, { foreignKey: 'userId' });
Session.belongsTo(User, { foreignKey: 'userId' });
AuthOtp.belongsTo(User, { foreignKey: 'userId' });
AuthOtp.belongsTo(Session, { foreignKey: 'sessionId' });
AuthToken.belongsTo(User, { foreignKey: 'userId' });
AuthToken.belongsTo(Session, { foreignKey: 'sessionId' });
UserRecoveryCode.belongsTo(User, { foreignKey: 'userId' });
UserPasskey.belongsTo(User, { foreignKey: 'userId' });
AuthLockout.belongsTo(User, { foreignKey: 'userId' });

// Module 01 and 03 associations (module 03 section 7)
Organization.hasMany(Society, { foreignKey: 'organizationId' });
Society.belongsTo(Organization, { foreignKey: 'organizationId' });
Role.belongsTo(Society, { foreignKey: 'societyId' });
Role.belongsToMany(Permission, { through: RolePermission, foreignKey: 'roleId', otherKey: 'permissionId' });
Permission.belongsToMany(Role, { through: RolePermission, foreignKey: 'permissionId', otherKey: 'roleId' });
Role.hasMany(RolePermission, { foreignKey: 'roleId' });
RolePermission.belongsTo(Role, { foreignKey: 'roleId' });
RolePermission.belongsTo(Permission, { foreignKey: 'permissionId' });
Role.hasMany(SocietyMember, { foreignKey: 'roleId' });
Role.hasMany(Invitation, { foreignKey: 'roleId' });
SocietyMember.belongsTo(Society, { foreignKey: 'societyId' });
SocietyMember.belongsTo(User, { foreignKey: 'userId' });
SocietyMember.belongsTo(Role, { foreignKey: 'roleId' });
SocietyMember.belongsTo(Invitation, { foreignKey: 'invitationId', constraints: false });
SocietyMember.hasMany(MemberGrant, { foreignKey: 'memberId' });
MemberGrant.belongsTo(SocietyMember, { as: 'member', foreignKey: 'memberId' });
MemberGrant.belongsTo(Permission, { foreignKey: 'permissionId' });
Permission.hasMany(MemberGrant, { foreignKey: 'permissionId' });
Invitation.belongsTo(Society, { foreignKey: 'societyId' });
Invitation.belongsTo(Role, { foreignKey: 'roleId' });
Invitation.belongsTo(User, { as: 'inviter', foreignKey: 'invitedBy', constraints: false });
User.belongsTo(Role, { as: 'platformRole', foreignKey: 'platformRoleId', constraints: false });

// Module 04 associations (section 7)
Plan.hasMany(PlanVersion, { foreignKey: 'planId' });
Plan.belongsTo(PlanVersion, { as: 'currentVersion', foreignKey: 'currentVersionId', constraints: false });
PlanVersion.belongsTo(Plan, { foreignKey: 'planId' });
PlanVersion.hasMany(PlanEntitlement, { foreignKey: 'planVersionId' });
PlanEntitlement.belongsTo(PlanVersion, { foreignKey: 'planVersionId' });
Addon.hasMany(SubscriptionAddon, { foreignKey: 'addonId' });
Subscription.belongsTo(Society, { foreignKey: 'societyId' });
Subscription.belongsTo(Plan, { foreignKey: 'planId' });
Subscription.belongsTo(PlanVersion, { as: 'planVersion', foreignKey: 'planVersionId' });
Subscription.belongsTo(PlanVersion, { as: 'pendingPlanVersion', foreignKey: 'pendingPlanVersionId' });
Subscription.belongsTo(PlanVersion, {
  as: 'downgradedFromPlanVersion',
  foreignKey: 'downgradedFromPlanVersionId',
});
Subscription.hasMany(SubscriptionAddon, { foreignKey: 'subscriptionId' });
SubscriptionAddon.belongsTo(Subscription, { foreignKey: 'subscriptionId' });
SubscriptionAddon.belongsTo(Addon, { foreignKey: 'addonId' });
Society.hasOne(Subscription, {
  as: 'liveSubscription',
  foreignKey: 'societyId',
  scope: { status: { [Op.ne]: 'CANCELLED' } },
});
EntitlementOverride.belongsTo(Society, { foreignKey: 'societyId' });
FeatureFlag.hasMany(FeatureFlagOverride, { foreignKey: 'flagId' });
FeatureFlagOverride.belongsTo(FeatureFlag, { foreignKey: 'flagId' });
FeatureFlagOverride.belongsTo(Society, { foreignKey: 'societyId' });
UsageCounter.belongsTo(Society, { foreignKey: 'societyId' });

// Module 05 associations (section 7)
Society.hasMany(SocietyLifecycleEvent, { as: 'lifecycleEvents', foreignKey: 'societyId' });
SocietyLifecycleEvent.belongsTo(Society, { foreignKey: 'societyId' });
SocietyLifecycleEvent.belongsTo(User, { as: 'actor', foreignKey: 'actorUserId' });
Society.belongsTo(User, { as: 'creator', foreignKey: 'creatorUserId' });
SupportAccessGrant.belongsTo(Society, { foreignKey: 'societyId' });
SupportAccessGrant.belongsTo(User, { as: 'requester', foreignKey: 'platformUserId' });
SupportAccessGrant.belongsTo(User, { as: 'decidedBy', foreignKey: 'decidedByUserId' });
SupportAccessGrant.belongsTo(User, { as: 'endedBy', foreignKey: 'endedByUserId' });
SocietyNote.belongsTo(Society, { foreignKey: 'societyId' });
SocietyNote.belongsTo(User, { as: 'author', foreignKey: 'createdBy' });
DataExport.belongsTo(Society, { foreignKey: 'societyId' });
DataExport.belongsTo(User, { as: 'requestedBy', foreignKey: 'requestedByUserId' });

// Module 06 associations (section 7). `belongsTo(File, { as: 'pdf' })` waits for the module 01 files table.
Society.hasMany(PlatformInvoice, { foreignKey: 'societyId' });
PlatformInvoice.belongsTo(Society, { foreignKey: 'societyId' });
PlatformInvoice.belongsTo(Subscription, { foreignKey: 'subscriptionId' });
PlatformInvoice.hasMany(PlatformInvoiceLine, { as: 'lines', foreignKey: 'invoiceId' });
PlatformInvoice.hasMany(PlatformInvoice, { as: 'creditNotes', foreignKey: 'originalInvoiceId' });
PlatformInvoice.belongsTo(PlatformInvoice, { as: 'originalInvoice', foreignKey: 'originalInvoiceId' });
PlatformInvoice.hasMany(PlatformPayment, { as: 'payments', foreignKey: 'invoiceId' });
PlatformInvoice.hasMany(DunningEvent, { as: 'dunningEvents', foreignKey: 'invoiceId' });
PlatformInvoiceLine.belongsTo(PlatformInvoice, { as: 'invoice', foreignKey: 'invoiceId' });
PlatformInvoiceLine.belongsTo(PlanVersion, { as: 'planVersion', foreignKey: 'planVersionId' });
PlatformPayment.belongsTo(Society, { foreignKey: 'societyId' });
PlatformPayment.belongsTo(PlatformInvoice, { as: 'invoice', foreignKey: 'invoiceId' });
PlatformPayment.belongsTo(PlatformPayment, { as: 'sourcePayment', foreignKey: 'sourcePaymentId' });
PlatformPayment.hasMany(PlatformPayment, { as: 'refunds', foreignKey: 'sourcePaymentId' });
PlatformCredit.belongsTo(Society, { foreignKey: 'societyId' });
PlatformCredit.belongsTo(PlatformInvoice, { as: 'invoice', foreignKey: 'invoiceId' });
PlatformCredit.belongsTo(PlatformPayment, { as: 'payment', foreignKey: 'paymentId' });
DunningEvent.belongsTo(Society, { foreignKey: 'societyId' });
DunningEvent.belongsTo(PlatformInvoice, { as: 'invoice', foreignKey: 'invoiceId' });

// Module 07 associations (section 7)
PlatformTicket.belongsTo(Society, { foreignKey: 'societyId' });
PlatformTicket.belongsTo(User, { as: 'raisedBy', foreignKey: 'raisedByUserId' });
PlatformTicket.belongsTo(User, { as: 'assignee', foreignKey: 'assigneeUserId' });
PlatformTicket.hasMany(PlatformTicketMessage, { as: 'messages', foreignKey: 'ticketId' });
PlatformTicketMessage.belongsTo(PlatformTicket, { foreignKey: 'ticketId' });
PlatformTicketMessage.belongsTo(User, { as: 'author', foreignKey: 'authorUserId' });
ServiceProvider.hasMany(Incident, { foreignKey: 'serviceProviderId' });
Incident.belongsTo(ServiceProvider, { foreignKey: 'serviceProviderId' });
Incident.hasMany(PlatformNotification, { foreignKey: 'incidentId' });
PlatformNotification.belongsTo(Incident, { foreignKey: 'incidentId' });

// Module 08 associations (section 7)
Building.belongsTo(Society, { foreignKey: 'societyId' });
Building.belongsTo(Building, { as: 'parent', foreignKey: 'parentBuildingId' });
Building.hasMany(Building, { as: 'wings', foreignKey: 'parentBuildingId' });
Building.hasMany(Unit, { foreignKey: 'buildingId' });
Building.hasOne(LocationNode, {
  as: 'locationNode',
  foreignKey: 'buildingId',
  scope: { nodeType: 'BUILDING' },
});
Unit.belongsTo(Society, { foreignKey: 'societyId' });
Unit.belongsTo(Building, { foreignKey: 'buildingId' });
SocietySetting.belongsTo(Society, { foreignKey: 'societyId' });
OnboardingStep.belongsTo(Society, { foreignKey: 'societyId' });
Holiday.belongsTo(Society, { foreignKey: 'societyId' });
LocationNode.belongsTo(Society, { foreignKey: 'societyId' });
LocationNode.belongsTo(LocationNode, { as: 'parent', foreignKey: 'parentId' });
LocationNode.hasMany(LocationNode, { as: 'children', foreignKey: 'parentId' });
LocationNode.belongsTo(Building, { foreignKey: 'buildingId' });

// Module 09 associations (section 7)
Resident.belongsTo(Society, { foreignKey: 'societyId' });
Resident.belongsTo(User, { foreignKey: 'userId' });
Resident.belongsTo(SocietyMember, { as: 'member', foreignKey: 'memberId' });
Resident.belongsTo(Resident, { as: 'localRepresentative', foreignKey: 'localRepresentativeResidentId' });
Resident.hasMany(UnitResident, { foreignKey: 'residentId' });
Resident.hasOne(EmergencyProfile, { foreignKey: 'residentId' });
Resident.hasMany(ResidentDocument, { foreignKey: 'residentId' });
Resident.hasMany(Pet, { foreignKey: 'ownerResidentId' });
UnitResident.belongsTo(Resident, { foreignKey: 'residentId' });
UnitResident.belongsTo(Unit, { foreignKey: 'unitId' });
UnitResident.belongsTo(Tenancy, { foreignKey: 'tenancyId' });
UnitResident.belongsTo(OwnershipTransfer, { foreignKey: 'ownershipTransferId' });
Tenancy.belongsTo(Unit, { foreignKey: 'unitId' });
Tenancy.belongsTo(Resident, { as: 'tenant', foreignKey: 'tenantResidentId' });
Tenancy.belongsTo(Resident, { as: 'landlord', foreignKey: 'landlordResidentId' });
Tenancy.hasMany(UnitResident, { foreignKey: 'tenancyId' });
ResidentDocument.belongsTo(Resident, { foreignKey: 'residentId' });
ResidentDocument.belongsTo(Unit, { foreignKey: 'unitId' });
JoinRequest.belongsTo(User, { foreignKey: 'userId' });
JoinRequest.belongsTo(Unit, { foreignKey: 'unitId' });
JoinRequest.belongsTo(Resident, { as: 'confirmer', foreignKey: 'confirmerResidentId' });
JoinRequest.belongsTo(Resident, { foreignKey: 'residentId' });
MoveRequest.belongsTo(Unit, { foreignKey: 'unitId' });
MoveRequest.belongsTo(Tenancy, { foreignKey: 'tenancyId' });
MoveRequest.belongsTo(Resident, { as: 'requestedBy', foreignKey: 'requestedByResidentId' });
RenovationPermit.belongsTo(Unit, { foreignKey: 'unitId' });
RenovationPermit.belongsTo(Resident, { as: 'requestedBy', foreignKey: 'requestedByResidentId' });
OwnershipTransfer.belongsTo(Unit, { foreignKey: 'unitId' });
OwnershipTransfer.hasMany(UnitResident, { foreignKey: 'ownershipTransferId' });
OwnershipTransfer.belongsTo(Resident, { as: 'initiatedBy', foreignKey: 'initiatedByResidentId' });
Pet.belongsTo(Unit, { foreignKey: 'unitId' });
Pet.belongsTo(Resident, { as: 'owner', foreignKey: 'ownerResidentId' });
EmergencyProfile.belongsTo(Resident, { foreignKey: 'residentId' });
CommitteeTerm.belongsTo(Society, { foreignKey: 'societyId' });
CommitteeTerm.belongsTo(CommitteeTerm, { as: 'predecessor', foreignKey: 'predecessorTermId' });
CommitteeTerm.hasOne(CommitteeTerm, { as: 'successor', foreignKey: 'predecessorTermId' });

// Module 11 associations (section 7). Units, residents and files are not associated: financial rows keep plain ids.
ChargeHead.belongsTo(Society, { foreignKey: 'societyId' });
ChargeHead.hasMany(BillingRule, { foreignKey: 'chargeHeadId' });
ChargeHead.hasMany(InvoiceLine, { foreignKey: 'chargeHeadId' });
BillingRule.belongsTo(ChargeHead, { foreignKey: 'chargeHeadId' });
BillingRule.hasMany(BillingRuleVersion, { as: 'versions', foreignKey: 'billingRuleId' });
BillingRuleVersion.belongsTo(BillingRule, { foreignKey: 'billingRuleId' });
BillingRuleVersion.belongsTo(BillSplitRule, { foreignKey: 'billSplitRuleId' });
BillSplitRule.hasMany(BillingRuleVersion, { foreignKey: 'billSplitRuleId' });
LateFeePolicy.hasMany(BillingNote, { foreignKey: 'lateFeePolicyId' });
BillingNote.belongsTo(LateFeePolicy, { foreignKey: 'lateFeePolicyId' });
BillingRun.hasMany(BillingRunItem, { as: 'items', foreignKey: 'billingRunId' });
BillingRun.hasMany(Invoice, { foreignKey: 'billingRunId' });
BillingRunItem.belongsTo(BillingRun, { foreignKey: 'billingRunId' });
BillingRunItem.belongsTo(Invoice, { foreignKey: 'invoiceId' });
Invoice.belongsTo(BillingRun, { foreignKey: 'billingRunId' });
Invoice.hasMany(InvoiceLine, { as: 'lines', foreignKey: 'invoiceId' });
Invoice.hasMany(BillingNote, { as: 'notes', foreignKey: 'invoiceId' });
BillingNote.belongsTo(Invoice, { foreignKey: 'invoiceId' });
BillingNote.hasMany(InvoiceLine, { as: 'lines', foreignKey: 'billingNoteId' });
InvoiceLine.belongsTo(Invoice, { foreignKey: 'invoiceId' });
InvoiceLine.belongsTo(BillingNote, { foreignKey: 'billingNoteId' });
InvoiceLine.belongsTo(ChargeHead, { foreignKey: 'chargeHeadId' });
InvoiceLine.belongsTo(InvoiceLine, { as: 'refLine', foreignKey: 'refInvoiceLineId' });
OpeningBalance.belongsTo(Invoice, { foreignKey: 'invoiceId' });

// Module 12 associations (section 7). Associations to modules 13, 14 and 29 tables are added when those exist.
PaymentOrder.belongsTo(Unit, { foreignKey: 'unitId' });
PaymentOrder.belongsTo(User, { as: 'payer', foreignKey: 'payerUserId' });
PaymentOrder.belongsTo(AutopayMandate, { as: 'mandate', foreignKey: 'mandateId' });
PaymentOrder.hasMany(Payment, { foreignKey: 'paymentOrderId' });
Payment.belongsTo(Unit, { foreignKey: 'unitId' });
Payment.belongsTo(PaymentOrder, { foreignKey: 'paymentOrderId' });
Payment.belongsTo(User, { as: 'payer', foreignKey: 'payerUserId' });
Payment.belongsTo(Payment, { as: 'duplicateOf', foreignKey: 'duplicateOfPaymentId' });
Payment.hasMany(PaymentAllocation, { foreignKey: 'paymentId' });
Payment.hasMany(Refund, { foreignKey: 'paymentId' });
Payment.hasMany(UnitAdvance, { foreignKey: 'paymentId' });
PaymentAllocation.belongsTo(Payment, { foreignKey: 'paymentId' });
PaymentAllocation.belongsTo(UnitAdvance, { foreignKey: 'unitAdvanceId' });
PaymentAllocation.belongsTo(Invoice, { foreignKey: 'invoiceId' });
PaymentAllocation.belongsTo(CollectionRequest, { foreignKey: 'collectionRequestId' });
PaymentAllocation.belongsTo(PaymentAllocation, { as: 'reversalOf', foreignKey: 'reversalOfId' });
Refund.belongsTo(Payment, { foreignKey: 'paymentId' });
Refund.belongsTo(Unit, { foreignKey: 'unitId' });
Refund.hasMany(UnitAdvance, { foreignKey: 'refundId' });
UnitAdvance.belongsTo(Unit, { foreignKey: 'unitId' });
UnitAdvance.belongsTo(Payment, { foreignKey: 'paymentId' });
UnitAdvance.belongsTo(Refund, { foreignKey: 'refundId' });
AutopayMandate.belongsTo(Unit, { foreignKey: 'unitId' });
AutopayMandate.belongsTo(User, { as: 'payer', foreignKey: 'payerUserId' });
AutopayMandate.hasMany(PaymentOrder, { foreignKey: 'mandateId' });
Collection.hasMany(CollectionRequest, { as: 'requests', foreignKey: 'collectionId' });
Collection.belongsTo(User, { as: 'creator', foreignKey: 'createdBy' });
CollectionRequest.belongsTo(Collection, { foreignKey: 'collectionId' });
CollectionRequest.belongsTo(Unit, { foreignKey: 'unitId' });
CollectionRequest.hasMany(PaymentAllocation, { foreignKey: 'collectionRequestId' });
// Module 14 associations (section 7)
ApprovalRule.hasMany(ApprovalRequest, { foreignKey: 'ruleId' });
ApprovalRequest.belongsTo(ApprovalRule, { as: 'rule', foreignKey: 'ruleId' });
ApprovalRequest.hasMany(ApprovalAction, { as: 'actions', foreignKey: 'requestId' });
ApprovalRequest.belongsTo(User, { as: 'requester', foreignKey: 'requesterUserId' });
ApprovalAction.belongsTo(ApprovalRequest, { foreignKey: 'requestId' });
ApprovalAction.belongsTo(User, { as: 'actor', foreignKey: 'actorUserId' });
ApprovalAction.belongsTo(ApprovalDelegation, { as: 'delegation', foreignKey: 'delegationId' });
ApprovalDelegation.belongsTo(User, { as: 'delegator', foreignKey: 'delegatorUserId' });
ApprovalDelegation.belongsTo(User, { as: 'delegate', foreignKey: 'delegateUserId' });
// Module 15 associations (section 7)
TicketCategory.belongsTo(TicketCategory, { as: 'parent', foreignKey: 'parentId' });
TicketCategory.hasMany(TicketCategory, { as: 'children', foreignKey: 'parentId' });
TicketCategory.belongsTo(SlaPolicy, { foreignKey: 'slaPolicyId' });
TicketCategory.hasMany(Ticket, { foreignKey: 'categoryId' });
SlaPolicy.hasMany(TicketCategory, { foreignKey: 'slaPolicyId' });
SlaPolicy.hasMany(Ticket, { foreignKey: 'slaPolicyId' });
EscalationRule.belongsTo(TicketCategory, { foreignKey: 'categoryId' });
EscalationRule.hasMany(TicketComment, { foreignKey: 'escalationRuleId' });
Ticket.belongsTo(Unit, { foreignKey: 'unitId' });
Ticket.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
Ticket.belongsTo(Building, { as: 'affectedBuilding', foreignKey: 'affectedBuildingId' });
Ticket.belongsTo(TicketCategory, { as: 'category', foreignKey: 'categoryId' });
Ticket.belongsTo(TicketCategory, { as: 'subCategory', foreignKey: 'subCategoryId' });
Ticket.belongsTo(SlaPolicy, { foreignKey: 'slaPolicyId' });
Ticket.belongsTo(Invoice, { foreignKey: 'invoiceId' });
Ticket.belongsTo(Invoice, { as: 'chargeInvoice', foreignKey: 'chargeInvoiceId' });
Ticket.belongsTo(User, { as: 'requester', foreignKey: 'requesterUserId' });
Ticket.belongsTo(TicketAssignment, {
  as: 'currentAssignment',
  foreignKey: 'currentAssignmentId',
  constraints: false,
});
Ticket.belongsTo(Ticket, { as: 'mergedInto', foreignKey: 'mergedIntoTicketId' });
Ticket.hasMany(TicketComment, { foreignKey: 'ticketId' });
Ticket.hasMany(TicketUpvote, { foreignKey: 'ticketId' });
Ticket.hasMany(TicketAssignment, { foreignKey: 'ticketId', constraints: false });
TicketComment.belongsTo(Ticket, { foreignKey: 'ticketId' });
TicketComment.belongsTo(User, { as: 'author', foreignKey: 'authorUserId' });
TicketComment.belongsTo(EscalationRule, { foreignKey: 'escalationRuleId' });
TicketUpvote.belongsTo(Ticket, { foreignKey: 'ticketId' });
TicketUpvote.belongsTo(User, { foreignKey: 'userId' });
TicketUpvote.belongsTo(Unit, { foreignKey: 'unitId' });
TicketAssignment.belongsTo(Ticket, { foreignKey: 'ticketId', constraints: false });
TicketAssignment.belongsTo(User, { as: 'assignee', foreignKey: 'assigneeUserId' });

// Module 16 associations (section 7)
Notice.hasMany(NoticeReceipt, { foreignKey: 'noticeId' });
Notice.belongsTo(ApprovalRequest, { foreignKey: 'approvalRequestId', constraints: false });
NoticeReceipt.belongsTo(Notice, { foreignKey: 'noticeId' });
NoticeReceipt.belongsTo(User, { foreignKey: 'userId' });
NoticeReceipt.belongsTo(Unit, { foreignKey: 'unitId' });
Notification.belongsTo(User, { foreignKey: 'userId' });
Notification.belongsTo(Notification, { as: 'fallbackFrom', foreignKey: 'fallbackFromId' });
InboxItem.belongsTo(User, { foreignKey: 'userId' });
InboxItem.belongsTo(Society, { foreignKey: 'societyId' });
NotificationPreference.belongsTo(User, { foreignKey: 'userId' });
PushSubscription.belongsTo(User, { foreignKey: 'userId' });
EmergencyBroadcast.hasMany(EmergencyResponse, { foreignKey: 'broadcastId' });
EmergencyResponse.belongsTo(EmergencyBroadcast, { foreignKey: 'broadcastId' });
EmergencyResponse.belongsTo(Unit, { foreignKey: 'unitId' });
Survey.hasMany(SurveyQuestion, { as: 'questions', foreignKey: 'surveyId' });
Survey.hasMany(SurveyResponse, { foreignKey: 'surveyId' });
SurveyQuestion.belongsTo(Survey, { foreignKey: 'surveyId' });
SurveyResponse.belongsTo(Survey, { foreignKey: 'surveyId' });
SurveyResponse.belongsTo(SurveyQuestion, { foreignKey: 'questionId' });

// Module 13 associations (section 7).
LedgerAccount.belongsTo(LedgerAccount, { as: 'parent', foreignKey: 'parentId' });
LedgerAccount.hasMany(LedgerAccount, { as: 'children', foreignKey: 'parentId' });
LedgerAccount.hasMany(JournalLine, { foreignKey: 'ledgerAccountId' });
LedgerAccount.hasOne(BankAccount, { foreignKey: 'ledgerAccountId' });
LedgerAccount.hasOne(Fund, { foreignKey: 'ledgerAccountId' });
JournalEntry.hasMany(JournalLine, { as: 'lines', foreignKey: 'journalEntryId' });
JournalEntry.belongsTo(JournalEntry, { as: 'reversalOf', foreignKey: 'reversalOfId' });
JournalLine.belongsTo(JournalEntry, { foreignKey: 'journalEntryId' });
JournalLine.belongsTo(LedgerAccount, { foreignKey: 'ledgerAccountId' });
JournalLine.belongsTo(Fund, { foreignKey: 'fundId' });
SocietyBalance.belongsTo(Society, { foreignKey: 'societyId' });
SocietyBalance.hasMany(BalanceHistory, { foreignKey: 'societyId', sourceKey: 'societyId' });
BalanceHistory.belongsTo(JournalEntry, { foreignKey: 'journalEntryId' });
Fund.belongsTo(LedgerAccount, { foreignKey: 'ledgerAccountId' });
Fund.hasMany(JournalLine, { foreignKey: 'fundId' });
Fund.hasMany(Expense, { foreignKey: 'fundId' });
Expense.belongsTo(LedgerAccount, { as: 'head', foreignKey: 'ledgerAccountId' });
Expense.belongsTo(LedgerAccount, { as: 'paidFrom', foreignKey: 'paidFromLedgerAccountId' });
Expense.belongsTo(Fund, { foreignKey: 'fundId' });
Expense.belongsTo(BankAccount, { foreignKey: 'bankAccountId' });
Expense.belongsTo(JournalEntry, { foreignKey: 'journalEntryId' });
BankAccount.belongsTo(LedgerAccount, { foreignKey: 'ledgerAccountId' });
BankAccount.hasMany(BankStatementImport, { foreignKey: 'bankAccountId' });
BankAccount.hasMany(Settlement, { foreignKey: 'bankAccountId' });
Settlement.belongsTo(BankAccount, { foreignKey: 'bankAccountId' });
Settlement.belongsTo(JournalEntry, { foreignKey: 'journalEntryId' });
BankStatementImport.belongsTo(BankAccount, { foreignKey: 'bankAccountId' });
BankStatementImport.hasMany(BankStatementLine, { as: 'lines', foreignKey: 'importId' });
BankStatementLine.belongsTo(BankStatementImport, { foreignKey: 'importId' });
BankStatementLine.belongsTo(JournalLine, { as: 'matchedLine', foreignKey: 'matchedJournalLineId' });
Deposit.belongsTo(LedgerAccount, { foreignKey: 'ledgerAccountId' });
Deposit.belongsTo(Unit, { foreignKey: 'unitId' });

// Module 17 associations (section 7). Photo and file ids are plain ids (module 01 owns `files`).
Visitor.belongsTo(Society, { foreignKey: 'societyId' });
Visitor.hasMany(VisitorEntry, { foreignKey: 'visitorId' });
VisitorPass.belongsTo(Unit, { foreignKey: 'unitId' });
VisitorPass.belongsTo(User, { as: 'host', foreignKey: 'hostUserId' });
VisitorPass.belongsTo(Visitor, { foreignKey: 'visitorId' });
VisitorPass.hasMany(VisitorEntry, { foreignKey: 'passId' });
GuardDevice.belongsTo(LocationNode, { as: 'gate', foreignKey: 'gateNodeId' });
GuardDevice.hasMany(GuardShift, { foreignKey: 'startDeviceId' });
VisitorEntry.belongsTo(Visitor, { foreignKey: 'visitorId' });
VisitorEntry.belongsTo(Unit, { foreignKey: 'unitId' });
VisitorEntry.belongsTo(VisitorPass, { foreignKey: 'passId' });
VisitorEntry.belongsTo(LocationNode, { as: 'entryGate', foreignKey: 'entryGateNodeId' });
VisitorEntry.belongsTo(LocationNode, { as: 'exitGate', foreignKey: 'exitGateNodeId' });
VisitorEntry.belongsTo(GuardDevice, { foreignKey: 'guardDeviceId' });
VisitorEntry.belongsTo(BlacklistEntry, { foreignKey: 'blacklistEntryId' });
Delivery.belongsTo(Unit, { foreignKey: 'unitId' });
Delivery.belongsTo(LocationNode, { as: 'gate', foreignKey: 'receivedGateNodeId' });
GuardShift.belongsTo(User, { as: 'guard', foreignKey: 'guardUserId' });
GuardShift.belongsTo(LocationNode, { as: 'gate', foreignKey: 'gateNodeId' });
GuardShift.belongsTo(GuardDevice, { as: 'startDevice', foreignKey: 'startDeviceId' });
PatrolCheckpoint.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
PatrolCheckpoint.hasMany(PatrolScan, { foreignKey: 'checkpointId' });
PatrolRound.hasMany(PatrolScan, { foreignKey: 'roundId' });
PatrolScan.belongsTo(PatrolRound, { foreignKey: 'roundId' });
PatrolScan.belongsTo(PatrolCheckpoint, { foreignKey: 'checkpointId' });
PatrolScan.belongsTo(SecurityIncident, { foreignKey: 'incidentId' });
SecurityIncident.belongsTo(SosAlert, { foreignKey: 'sosAlertId' });
SecurityIncident.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
SecurityIncident.hasMany(PatrolScan, { foreignKey: 'incidentId' });
SosAlert.belongsTo(Unit, { foreignKey: 'unitId' });
SosAlert.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
SosAlert.belongsTo(User, { as: 'raisedBy', foreignKey: 'raisedByUserId' });
SosAlert.belongsTo(SecurityIncident, { as: 'incident', foreignKey: 'incidentId' });
BlacklistEntry.hasMany(VisitorEntry, { foreignKey: 'blacklistEntryId' });
AccessCard.belongsTo(Unit, { foreignKey: 'unitId' });
AccessCard.belongsTo(AccessCard, { as: 'replaces', foreignKey: 'replacesCardId' });
KeyRegisterEntry.belongsTo(Unit, { foreignKey: 'unitId' });
KeyRegisterEntry.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });

// Module 18 associations (section 7). `coverPhotoFileId` is a plain id (module 01 owns `files`); invoices, deposits, orders and approval
// requests are read through modules 11, 13, 12 and 14.
Amenity.hasOne(AmenityRule, { as: 'rules', foreignKey: 'amenityId' });
Amenity.hasMany(AmenityBlackout, { foreignKey: 'amenityId' });
Amenity.hasMany(Booking, { foreignKey: 'amenityId' });
Amenity.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
AmenityRule.belongsTo(Amenity, { foreignKey: 'amenityId' });
AmenityBlackout.belongsTo(Amenity, { foreignKey: 'amenityId' });
AmenityBlackout.hasMany(Booking, { foreignKey: 'blackoutId' });
Booking.belongsTo(Amenity, { foreignKey: 'amenityId' });
Booking.belongsTo(AmenityBlackout, { foreignKey: 'blackoutId' });
Booking.belongsTo(Unit, { foreignKey: 'unitId' });
Booking.belongsTo(User, { as: 'bookedBy', foreignKey: 'bookedByUserId' });

// Module 19 associations (section 7). File ids (`documentFileId`, RC / insurance / PUC, `photoFileIds`, `drawResultFileId`) are plain ids (module 01
// owns files); invoices are read through module 11; `evMeterId` (module 21) and `ruleViolationId` (module 23) are plain ids until those modules exist.
ParkingSlot.belongsTo(Society, { foreignKey: 'societyId' });
ParkingSlot.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
ParkingSlot.belongsTo(Unit, { as: 'parkingUnit', foreignKey: 'unitId' });
ParkingSlot.hasMany(SlotAllotment, { foreignKey: 'slotId' });
ParkingSlot.hasMany(ParkingViolation, { foreignKey: 'slotId' });
SlotAllotment.belongsTo(ParkingSlot, { foreignKey: 'slotId' });
SlotAllotment.belongsTo(Unit, { foreignKey: 'unitId' });
SlotAllotment.belongsTo(SlotAllotment, { as: 'parent', foreignKey: 'parentAllotmentId' });
SlotAllotment.hasMany(SlotAllotment, { as: 'rentals', foreignKey: 'parentAllotmentId' });
SlotAllotment.belongsTo(SlotAllotment, { as: 'previous', foreignKey: 'previousAllotmentId' });
SlotAllotment.belongsTo(Invoice, { as: 'oneTimeInvoice', foreignKey: 'oneTimeInvoiceId' });
SlotAllotment.belongsTo(VisitorEntry, { foreignKey: 'visitorEntryId' });
Vehicle.belongsTo(Unit, { foreignKey: 'unitId' });
Vehicle.belongsTo(Resident, { as: 'owner', foreignKey: 'ownerResidentId' });
Vehicle.belongsTo(User, { as: 'registeredBy', foreignKey: 'registeredByUserId' });
Vehicle.hasMany(VehicleSticker, { foreignKey: 'vehicleId' });
VehicleSticker.belongsTo(Vehicle, { foreignKey: 'vehicleId' });
VehicleSticker.belongsTo(Unit, { foreignKey: 'unitId' });
VehicleSticker.belongsTo(VehicleSticker, { as: 'replacedBy', foreignKey: 'replacedById' });
VehicleSticker.belongsTo(Invoice, { as: 'feeInvoice', foreignKey: 'feeInvoiceId' });
ParkingViolation.belongsTo(ParkingSlot, { foreignKey: 'slotId' });
ParkingViolation.belongsTo(LocationNode, { foreignKey: 'locationNodeId' });
ParkingViolation.belongsTo(Vehicle, { foreignKey: 'vehicleId' });
ParkingViolation.belongsTo(Unit, { as: 'offenderUnit', foreignKey: 'offenderUnitId' });
ParkingViolation.belongsTo(Unit, { as: 'reporterUnit', foreignKey: 'reporterUnitId' });
ParkingViolation.belongsTo(User, { as: 'reporter', foreignKey: 'reportedByUserId' });
ParkingViolation.belongsTo(SlotAllotment, { as: 'guestAllotment', foreignKey: 'guestAllotmentId' });
ParkingWaitlist.belongsTo(Unit, { foreignKey: 'unitId' });
ParkingWaitlist.belongsTo(ParkingSlot, { as: 'offeredSlot', foreignKey: 'offeredSlotId' });
ParkingWaitlist.belongsTo(ParkingSlot, { as: 'drawSlot', foreignKey: 'drawSlotId' });
ParkingWaitlist.belongsTo(SlotAllotment, { as: 'allotment', foreignKey: 'allotmentId' });
// module 20 (section 7; files live outside MySQL, so no photo / document associations)
SocietyStaff.belongsTo(Society, { foreignKey: 'societyId' });
SocietyStaff.belongsTo(User, { as: 'user', foreignKey: 'userId' });
SocietyStaff.hasMany(StaffShift, { foreignKey: 'staffId' });
SocietyStaff.hasMany(StaffAttendance, { foreignKey: 'staffId' });
SocietyStaff.hasMany(StaffVerification, { foreignKey: 'staffId' });
StaffShift.belongsTo(SocietyStaff, { as: 'staff', foreignKey: 'staffId' });
StaffShift.belongsTo(StaffAttendance, { as: 'leave', foreignKey: 'leaveId' });
StaffShift.hasMany(StaffAttendance, { as: 'visits', foreignKey: 'staffShiftId' });
DomesticHelp.belongsTo(Society, { foreignKey: 'societyId' });
DomesticHelp.hasMany(DomesticHelpUnit, { as: 'links', foreignKey: 'domesticHelpId' });
DomesticHelp.hasMany(StaffAttendance, { foreignKey: 'domesticHelpId' });
DomesticHelp.hasMany(StaffVerification, { foreignKey: 'domesticHelpId' });
DomesticHelpUnit.belongsTo(DomesticHelp, { as: 'help', foreignKey: 'domesticHelpId' });
DomesticHelpUnit.belongsTo(Unit, { foreignKey: 'unitId' });
StaffAttendance.belongsTo(SocietyStaff, { as: 'staff', foreignKey: 'staffId' });
StaffAttendance.belongsTo(DomesticHelp, { as: 'help', foreignKey: 'domesticHelpId' });
StaffAttendance.belongsTo(StaffShift, { as: 'shift', foreignKey: 'staffShiftId' });
StaffVerification.belongsTo(SocietyStaff, { as: 'staff', foreignKey: 'staffId' });
StaffVerification.belongsTo(DomesticHelp, { as: 'help', foreignKey: 'domesticHelpId' });
// module 21 (section 7; files live outside MySQL, so no file associations)
Vendor.belongsTo(Society, { foreignKey: 'societyId' });
Vendor.belongsTo(User, { as: 'portalUser', foreignKey: 'portalUserId' });
Vendor.hasMany(VendorContract, { as: 'contracts', foreignKey: 'vendorId' });
Vendor.hasMany(PurchaseOrder, { as: 'purchaseOrders', foreignKey: 'vendorId' });
Vendor.hasMany(VendorBill, { as: 'bills', foreignKey: 'vendorId' });
Vendor.hasMany(SocietyStaff, { as: 'staff', foreignKey: 'vendorId' });
VendorContract.belongsTo(Vendor, { as: 'vendor', foreignKey: 'vendorId' });
VendorContract.belongsTo(VendorContract, { as: 'previous', foreignKey: 'previousContractId' });
Asset.belongsTo(Asset, { as: 'parent', foreignKey: 'parentAssetId' });
Asset.hasMany(Asset, { as: 'children', foreignKey: 'parentAssetId' });
Asset.belongsTo(LocationNode, { as: 'location', foreignKey: 'locationNodeId' });
Asset.belongsTo(Vendor, { as: 'supplier', foreignKey: 'supplierVendorId' });
Asset.belongsTo(VendorContract, { as: 'amcContract', foreignKey: 'amcContractId' });
Asset.belongsTo(PurchaseOrder, { as: 'purchaseOrder', foreignKey: 'purchaseOrderId' });
PurchaseOrder.belongsTo(Vendor, { as: 'vendor', foreignKey: 'vendorId' });
PurchaseOrder.belongsTo(VendorContract, { as: 'contract', foreignKey: 'vendorContractId' });
PurchaseOrder.hasMany(PurchaseOrderLine, { as: 'lines', foreignKey: 'purchaseOrderId' });
PurchaseOrder.hasMany(VendorBill, { as: 'bills', foreignKey: 'purchaseOrderId' });
PurchaseOrderLine.belongsTo(PurchaseOrder, { as: 'purchaseOrder', foreignKey: 'purchaseOrderId' });
PurchaseOrderLine.belongsTo(Asset, { as: 'asset', foreignKey: 'assetId' });
VendorBill.belongsTo(Vendor, { as: 'vendor', foreignKey: 'vendorId' });
VendorBill.belongsTo(PurchaseOrder, { as: 'purchaseOrder', foreignKey: 'purchaseOrderId' });
VendorBill.belongsTo(VendorContract, { as: 'contract', foreignKey: 'vendorContractId' });
MaintenanceSchedule.belongsTo(Asset, { as: 'asset', foreignKey: 'assetId' });
MaintenanceSchedule.belongsTo(UtilityMeter, { as: 'meter', foreignKey: 'meterId' });
MaintenanceSchedule.belongsTo(SocietyStaff, { as: 'assigneeStaff', foreignKey: 'assigneeStaffId' });
MaintenanceSchedule.belongsTo(Vendor, { as: 'assigneeVendor', foreignKey: 'assigneeVendorId' });
MaintenanceSchedule.hasMany(WorkOrder, { as: 'workOrders', foreignKey: 'scheduleId' });
WorkOrder.belongsTo(MaintenanceSchedule, { as: 'schedule', foreignKey: 'scheduleId' });
WorkOrder.belongsTo(Ticket, { as: 'ticket', foreignKey: 'ticketId' });
WorkOrder.belongsTo(Asset, { as: 'asset', foreignKey: 'assetId' });
WorkOrder.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
WorkOrder.belongsTo(SocietyStaff, { as: 'assigneeStaff', foreignKey: 'assigneeStaffId' });
WorkOrder.belongsTo(Vendor, { as: 'assigneeVendor', foreignKey: 'assigneeVendorId' });
UtilityMeter.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
UtilityMeter.belongsTo(Asset, { as: 'asset', foreignKey: 'assetId' });
UtilityMeter.belongsTo(UtilityMeter, { as: 'replacedBy', foreignKey: 'replacedByMeterId' });
UtilityMeter.hasMany(UtilityReading, { as: 'readings', foreignKey: 'meterId' });
UtilityReading.belongsTo(UtilityMeter, { as: 'meter', foreignKey: 'meterId' });
UtilityReading.belongsTo(UtilityReading, { as: 'previous', foreignKey: 'previousReadingId' });
UtilityReading.belongsTo(WorkOrder, { as: 'workOrder', foreignKey: 'workOrderId' });

// module 22 (section 7)
Meeting.belongsTo(Society, { foreignKey: 'societyId' });
Meeting.belongsTo(Meeting, { as: 'parent', foreignKey: 'parentMeetingId' });
Meeting.hasMany(MeetingAttendee, { as: 'attendees', foreignKey: 'meetingId' });
Meeting.hasMany(AgendaItem, { as: 'items', foreignKey: 'meetingId' });
Meeting.hasMany(Resolution, { as: 'resolutions', foreignKey: 'meetingId' });
MeetingAttendee.belongsTo(Meeting, { as: 'meeting', foreignKey: 'meetingId' });
MeetingAttendee.belongsTo(User, { as: 'user', foreignKey: 'userId' });
MeetingAttendee.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
MeetingAttendee.belongsTo(MeetingAttendee, { as: 'proxyHolder', foreignKey: 'proxyHolderAttendeeId' });
AgendaItem.belongsTo(Meeting, { as: 'meeting', foreignKey: 'meetingId' });
AgendaItem.belongsTo(AgendaItem, { as: 'parentItem', foreignKey: 'parentItemId' });
AgendaItem.hasOne(Resolution, { as: 'resolution', foreignKey: 'agendaItemId' });
Resolution.belongsTo(Meeting, { as: 'meeting', foreignKey: 'meetingId' });
Resolution.belongsTo(AgendaItem, { as: 'agendaItem', foreignKey: 'agendaItemId' });
Resolution.belongsTo(Poll, { as: 'poll', foreignKey: 'pollId' });
Poll.hasMany(PollOption, { as: 'options', foreignKey: 'pollId' });
Poll.hasMany(PollVote, { as: 'roll', foreignKey: 'pollId' });
Poll.belongsTo(Meeting, { as: 'meeting', foreignKey: 'meetingId' });
Poll.belongsTo(AgendaItem, { as: 'agendaItem', foreignKey: 'agendaItemId' });
PollOption.belongsTo(Poll, { as: 'poll', foreignKey: 'pollId' });
PollVote.belongsTo(Poll, { as: 'poll', foreignKey: 'pollId' });
Election.hasMany(ElectionVote, { as: 'roll', foreignKey: 'electionId' });
Election.hasMany(ElectionCandidate, { as: 'candidates', foreignKey: 'electionId' });
ElectionVote.belongsTo(Election, { as: 'election', foreignKey: 'electionId' });
ElectionCandidate.belongsTo(Election, { as: 'election', foreignKey: 'electionId' });

// module 23 (section 7)
DocumentFolder.belongsTo(Society, { foreignKey: 'societyId' });
DocumentFolder.belongsTo(DocumentFolder, { as: 'parent', foreignKey: 'parentId' });
DocumentFolder.hasMany(DocumentFolder, { as: 'children', foreignKey: 'parentId' });
DocumentFolder.hasMany(Document, { as: 'documents', foreignKey: 'folderId' });
Document.belongsTo(DocumentFolder, { as: 'folder', foreignKey: 'folderId' });
Document.hasMany(DocumentVersion, { as: 'versions', foreignKey: 'documentId' });
Document.belongsTo(DocumentVersion, {
  as: 'currentVersion',
  foreignKey: 'currentVersionId',
  constraints: false,
});
DocumentVersion.belongsTo(Document, { as: 'document', foreignKey: 'documentId' });
MemberRegisterEntry.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
MemberRegisterEntry.belongsTo(Resident, { as: 'resident', foreignKey: 'residentId' });
MemberRegisterEntry.belongsTo(ShareCertificate, { as: 'shareCertificate', foreignKey: 'shareCertificateId' });
MemberRegisterEntry.hasMany(Nomination, { as: 'nominations', foreignKey: 'memberEntryId' });
ShareCertificate.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
ShareCertificate.belongsTo(ShareCertificate, { as: 'duplicateOf', foreignKey: 'duplicateOfId' });
ShareCertificate.belongsTo(ShareCertificate, {
  as: 'previousCertificate',
  foreignKey: 'previousCertificateId',
});
ShareCertificate.belongsTo(ShareCertificate, { as: 'supersededBy', foreignKey: 'supersededById' });
ShareCertificate.hasMany(MemberRegisterEntry, { as: 'registerEntries', foreignKey: 'shareCertificateId' });
Nomination.belongsTo(MemberRegisterEntry, { as: 'memberEntry', foreignKey: 'memberEntryId' });
ComplianceItem.hasMany(ComplianceOccurrence, { as: 'occurrences', foreignKey: 'itemId' });
ComplianceItem.belongsTo(User, { as: 'owner', foreignKey: 'ownerUserId' });
ComplianceItem.belongsTo(User, { as: 'backup', foreignKey: 'backupUserId' });
ComplianceOccurrence.belongsTo(ComplianceItem, { as: 'item', foreignKey: 'itemId' });
ComplianceOccurrence.belongsTo(Document, { as: 'evidence', foreignKey: 'evidenceDocumentId' });
SocietyRule.hasMany(RuleViolation, { as: 'violations', foreignKey: 'ruleId' });
RuleViolation.belongsTo(SocietyRule, { as: 'rule', foreignKey: 'ruleId' });
RuleViolation.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
RuleViolation.belongsTo(Invoice, { as: 'invoice', foreignKey: 'invoiceId' });
CertificateRequest.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
CertificateRequest.belongsTo(Resident, { as: 'requester', foreignKey: 'requesterResidentId' });
CertificateRequest.belongsTo(Invoice, { as: 'feeInvoice', foreignKey: 'feeInvoiceId' });
CertificateRequest.belongsTo(ShareCertificate, { as: 'shareCertificate', foreignKey: 'shareCertificateId' });

// module 24 (section 7)
SavedReport.belongsTo(Society, { foreignKey: 'societyId' });
SavedReport.belongsTo(User, { as: 'owner', foreignKey: 'ownerUserId' });
SavedReport.hasMany(ScheduledReport, { as: 'schedules', foreignKey: 'savedReportId' });
ScheduledReport.belongsTo(Society, { foreignKey: 'societyId' });
ScheduledReport.belongsTo(User, { as: 'owner', foreignKey: 'ownerUserId' });
ScheduledReport.belongsTo(SavedReport, { as: 'savedReport', foreignKey: 'savedReportId' });
KpiSnapshot.belongsTo(Society, { foreignKey: 'societyId' });
ResidentPreference.belongsTo(User, { foreignKey: 'userId' });
User.hasOne(ResidentPreference, { foreignKey: 'userId' });

// module 26 (section 7). Bookings and collections are read through modules 18 and 12, so they are not associated here.
Group.belongsTo(Society, { foreignKey: 'societyId' });
Group.hasMany(GroupMember, { as: 'members', foreignKey: 'groupId' });
Group.hasMany(Post, { as: 'posts', foreignKey: 'groupId' });
Group.hasMany(CommunityEvent, { as: 'events', foreignKey: 'groupId' });
CommunityEvent.belongsTo(Society, { foreignKey: 'societyId' });
CommunityEvent.belongsTo(User, { as: 'organiser', foreignKey: 'organiserUserId' });
CommunityEvent.belongsTo(Unit, { as: 'organiserUnit', foreignKey: 'organiserUnitId' });
CommunityEvent.belongsTo(Group, { as: 'group', foreignKey: 'groupId' });
CommunityEvent.belongsTo(LocationNode, { as: 'locationNode', foreignKey: 'locationNodeId' });
CommunityEvent.belongsTo(Building, { as: 'building', foreignKey: 'buildingId' });
CommunityEvent.hasMany(EventRsvp, { as: 'rsvps', foreignKey: 'eventId' });
CommunityEvent.hasMany(Post, { as: 'photoPosts', foreignKey: 'eventId' });
Post.belongsTo(Society, { foreignKey: 'societyId' });
Post.belongsTo(User, { as: 'author', foreignKey: 'authorUserId' });
Post.belongsTo(Unit, { as: 'authorUnit', foreignKey: 'authorUnitId' });
Post.belongsTo(Group, { as: 'group', foreignKey: 'groupId' });
Post.belongsTo(CommunityEvent, { as: 'event', foreignKey: 'eventId' });
Post.hasMany(PostComment, { as: 'comments', foreignKey: 'postId' });
Post.hasMany(PostReaction, { as: 'reactions', foreignKey: 'postId' });
PostComment.belongsTo(Post, { as: 'post', foreignKey: 'postId' });
PostComment.belongsTo(PostComment, { as: 'parent', foreignKey: 'parentCommentId' });
PostComment.hasMany(PostComment, { as: 'replies', foreignKey: 'parentCommentId' });
PostComment.belongsTo(User, { as: 'author', foreignKey: 'authorUserId' });
PostComment.belongsTo(Unit, { as: 'authorUnit', foreignKey: 'authorUnitId' });
PostComment.hasMany(PostReaction, { as: 'reactions', foreignKey: 'commentId' });
PostReaction.belongsTo(Post, { as: 'post', foreignKey: 'postId' });
PostReaction.belongsTo(PostComment, { as: 'comment', foreignKey: 'commentId' });
PostReaction.belongsTo(User, { as: 'user', foreignKey: 'userId' });
PostReport.belongsTo(User, { as: 'target', foreignKey: 'targetUserId' });
PostReport.belongsTo(User, { as: 'actor', foreignKey: 'actorUserId' });
PostReport.belongsTo(PostReport, { as: 'sourceReport', foreignKey: 'sourceReportId' });
EventRsvp.belongsTo(CommunityEvent, { as: 'event', foreignKey: 'eventId' });
EventRsvp.belongsTo(User, { as: 'user', foreignKey: 'userId' });
EventRsvp.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
MarketplaceListing.belongsTo(Society, { foreignKey: 'societyId' });
MarketplaceListing.belongsTo(User, { as: 'seller', foreignKey: 'sellerUserId' });
MarketplaceListing.belongsTo(Unit, { as: 'sellerUnit', foreignKey: 'sellerUnitId' });
GroupMember.belongsTo(Group, { as: 'group', foreignKey: 'groupId' });
GroupMember.belongsTo(User, { as: 'user', foreignKey: 'userId' });
GroupMember.belongsTo(Unit, { as: 'unit', foreignKey: 'unitId' });
LostFoundItem.belongsTo(Society, { foreignKey: 'societyId' });
LostFoundItem.belongsTo(User, { as: 'reporter', foreignKey: 'reporterUserId' });
LostFoundItem.belongsTo(User, { as: 'counterparty', foreignKey: 'counterpartyUserId' });
LostFoundItem.belongsTo(LocationNode, { as: 'locationNode', foreignKey: 'locationNodeId' });
// module 27 (7.1)
OfflineSyncBatch.belongsTo(Society, { foreignKey: 'societyId' });
OfflineSyncBatch.belongsTo(GuardDevice, { foreignKey: 'deviceId' });
GuardDevice.hasMany(OfflineSyncBatch, { foreignKey: 'deviceId' });
OfflineSyncBatch.belongsTo(User, { as: 'sender', foreignKey: 'createdBy' });

/** All models, filled in as modules add them. */
export const db = { sequelize, ...models };
export {
  User,
  Session,
  AuthOtp,
  AuthToken,
  UserRecoveryCode,
  UserPasskey,
  AuthLockout,
  AuditLog,
  Organization,
  Society,
  Permission,
  Role,
  RolePermission,
  SocietyMember,
  MemberGrant,
  Invitation,
  IdempotencyKey,
  Plan,
  PlanVersion,
  PlanEntitlement,
  Addon,
  Subscription,
  SubscriptionAddon,
  EntitlementOverride,
  FeatureFlag,
  FeatureFlagOverride,
  UsageCounter,
  SocietyLifecycleEvent,
  SupportAccessGrant,
  SocietyNote,
  DataExport,
  NumberSequence,
  PlatformInvoice,
  PlatformInvoiceLine,
  PlatformPayment,
  PlatformCredit,
  DunningEvent,
  PlatformSetting,
  PlatformTicket,
  PlatformTicketMessage,
  ServiceProvider,
  Incident,
  PlatformNotification,
  Building,
  Unit,
  SocietySetting,
  OnboardingStep,
  Holiday,
  LocationNode,
  Resident,
  UnitResident,
  Tenancy,
  ResidentDocument,
  JoinRequest,
  MoveRequest,
  RenovationPermit,
  OwnershipTransfer,
  Pet,
  EmergencyProfile,
  CommitteeTerm,
  ChargeHead,
  BillSplitRule,
  BillingRule,
  BillingRuleVersion,
  LateFeePolicy,
  BillingRun,
  Invoice,
  BillingRunItem,
  BillingNote,
  InvoiceLine,
  UnitLedgerEntry,
  OpeningBalance,
  PaymentOrder,
  Payment,
  PaymentAllocation,
  Refund,
  ApprovalRule,
  ApprovalRequest,
  ApprovalAction,
  ApprovalDelegation,
  PaymentWebhookEvent,
  AutopayMandate,
  UnitAdvance,
  Collection,
  CollectionRequest,
  LedgerAccount,
  Fund,
  JournalEntry,
  JournalLine,
  SocietyBalance,
  BalanceHistory,
  BankAccount,
  Expense,
  Settlement,
  BankStatementImport,
  BankStatementLine,
  Deposit,
  SlaPolicy,
  TicketCategory,
  EscalationRule,
  Ticket,
  TicketComment,
  TicketUpvote,
  TicketAssignment,
  Notice,
  NoticeReceipt,
  NotificationTemplate,
  Notification,
  InboxItem,
  NotificationPreference,
  PushSubscription,
  EmergencyBroadcast,
  EmergencyResponse,
  Survey,
  SurveyQuestion,
  SurveyResponse,
  Visitor,
  VisitorPass,
  GuardDevice,
  BlacklistEntry,
  VisitorEntry,
  Delivery,
  GuardShift,
  PatrolCheckpoint,
  PatrolRound,
  SecurityIncident,
  PatrolScan,
  SosAlert,
  AccessCard,
  KeyRegisterEntry,
  Amenity,
  AmenityRule,
  AmenityBlackout,
  Booking,
  ParkingSlot,
  SlotAllotment,
  Vehicle,
  VehicleSticker,
  ParkingViolation,
  ParkingWaitlist,
  SocietyStaff,
  StaffShift,
  DomesticHelp,
  DomesticHelpUnit,
  StaffAttendance,
  StaffVerification,
  Vendor,
  VendorContract,
  Asset,
  PurchaseOrder,
  PurchaseOrderLine,
  VendorBill,
  MaintenanceSchedule,
  WorkOrder,
  UtilityMeter,
  UtilityReading,
  Meeting,
  MeetingAttendee,
  AgendaItem,
  Resolution,
  Poll,
  PollOption,
  PollVote,
  Election,
  ElectionVote,
  ElectionCandidate,
  DocumentFolder,
  Document,
  DocumentVersion,
  MemberRegisterEntry,
  ShareCertificate,
  Nomination,
  ComplianceItem,
  ComplianceOccurrence,
  SocietyRule,
  RuleViolation,
  CertificateRequest,
  DocumentJob,
  SavedReport,
  ScheduledReport,
  KpiSnapshot,
  ResidentPreference,
  Group,
  CommunityEvent,
  Post,
  PostComment,
  PostReaction,
  PostReport,
  EventRsvp,
  MarketplaceListing,
  GroupMember,
  LostFoundItem,
  OfflineSyncBatch,
};

export async function closeDb(): Promise<void> {
  await sequelize.close();
}
