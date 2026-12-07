import { CERTIFICATE_TEMPLATE_VERSION, type CertificateType } from './documents.constants';

/**
 * Section 7.14: certificate PDF titles and bodies (merge fields in braces). `templateVersion = 1` for every type in this edition. The PDF prints
 * only the `details` fields of its type (BR-23-18). SHARE_DUPLICATE has no request PDF: its output is the share certificate (BR-23-29).
 */
export interface CertificateTemplate {
  certificateType: CertificateType;
  templateVersion: number;
  title: string;
  body: string;
}
const v = CERTIFICATE_TEMPLATE_VERSION;
export const CERTIFICATE_TEMPLATES: Record<
  Exclude<CertificateType, 'SHARE_DUPLICATE'>,
  CertificateTemplate
> = {
  NOC_SALE: {
    certificateType: 'NOC_SALE',
    templateVersion: v,
    title: 'No Objection Certificate (Sale)',
    body: 'This is to certify that {holderNames} is the member of {societyName} holding flat {unitLabel}. The society has no objection to the sale of the flat to {buyerName}, subject to the bye-laws and transfer procedure.',
  },
  NOC_RENT: {
    certificateType: 'NOC_RENT',
    templateVersion: v,
    title: 'No Objection Certificate (Leave and licence)',
    body: 'This is to certify that {holderNames} is the member of {societyName} holding flat {unitLabel}. The society has no objection to the flat {unitLabel} being given on leave and licence to {tenantName} from {tenancyStartDate} for {tenancyMonths} months, subject to police verification.',
  },
  NOC_LOAN: {
    certificateType: 'NOC_LOAN',
    templateVersion: v,
    title: 'No Objection Certificate (Loan)',
    body: 'This is to certify that {holderNames} is the member of {societyName} holding flat {unitLabel}. The society has no objection to {holderNames} mortgaging flat {unitLabel} to {bankName}, subject to the bye-laws.',
  },
  ADDRESS_PROOF: {
    certificateType: 'ADDRESS_PROOF',
    templateVersion: v,
    title: 'Address Proof Certificate',
    body: 'This is to certify that {applicantName} resides at {unitLabel}, {societyName}, {societyAddress}. Issued for {purposeFor}.',
  },
  NO_DUES: {
    certificateType: 'NO_DUES',
    templateVersion: v,
    title: 'No Dues Certificate',
    body: 'This is to certify that, as on {issuedOn}, no maintenance or other dues are outstanding against flat {unitLabel}.',
  },
  MEMBERSHIP: {
    certificateType: 'MEMBERSHIP',
    templateVersion: v,
    title: 'Membership Certificate',
    body: 'This is to certify that {holderNames} is a member of {societyName}, holding flat {unitLabel}, admitted on {admissionDate} (register serial {registerNo}).',
  },
};
/** BR-23-19 `MENTION`: dues line printed in the PDF. */
export const DUES_LINE = 'Outstanding dues at the date of issue: {duesText}';
