import { User, Vendor, VendorContract } from '../../models';
import { now } from '../../lib/clock';
import { accountNumberHash, encryptAccountNumber, last4 } from '../accounts/accounts.bank.crypto';
import type { VendorCategory, EntityType, TdsSection } from './vendors.constants';
import { demoSocietyId, type VendorsSeedReport } from './vendors.seed';
import { vendorCodeOf } from './vendors.vendors.service';

/**
 * Part 21.1 demo seed (7.11, `sky-heights` only): VEN-0001 Shree Ganesh Lift Services Pvt Ltd (LIFT, 194C, bank VERIFIED), VEN-0002 Aqua Pumps and
 * Engineers (PLUMBING, partnership), VEN-0003 Ramesh Yadav (PLUMBING, individual, UNREGISTERED) and the ACTIVE AMC "Lift AMC 2026-27"
 * (1 Apr 2026 – 31 Mar 2027, ₹64,000, SLA response 4 h). Idempotent by vendor code and contract title; development only.
 */
const VENDORS: {
  legalName: string;
  tradeName: string | null;
  entityType: EntityType;
  category: VendorCategory;
  gstin: string | null;
  pan: string;
  contactName: string;
  mobile: string;
  tds: TdsSection;
  bank?: { holder: string; ifsc: string; number: string };
}[] = [
  {
    legalName: 'Shree Ganesh Lift Services Pvt Ltd',
    tradeName: 'SG Lifts',
    entityType: 'PRIVATE_LIMITED',
    category: 'LIFT',
    gstin: '27AABCS1234F1ZR',
    pan: 'AABCS1234F',
    contactName: 'Ganesh Kulkarni',
    mobile: '9820012345',
    tds: '194C',
    bank: { holder: 'Shree Ganesh Lift Services Pvt Ltd', ifsc: 'HDFC0001234', number: '50100234564821' },
  },
  {
    legalName: 'Aqua Pumps and Engineers',
    tradeName: null,
    entityType: 'PARTNERSHIP',
    category: 'PLUMBING',
    gstin: '27AAKFA5678M1ZR',
    pan: 'AAKFA5678M',
    contactName: 'Sameer Joshi',
    mobile: '9820012346',
    tds: '194C',
  },
  {
    legalName: 'Ramesh Yadav',
    tradeName: null,
    entityType: 'INDIVIDUAL',
    category: 'PLUMBING',
    gstin: null,
    pan: 'BQRPK7788D',
    contactName: 'Ramesh Yadav',
    mobile: '9820012347',
    tds: 'NONE',
  },
];

/** The chairman of the demo society when present (verifier of VEN-0001's bank details), else null. */
async function demoChairmanId(): Promise<number | null> {
  const u = await User.findOne({ where: { mobile: '9820011111' }, attributes: ['id'] });
  return u?.id ?? null;
}

export async function seedVendorMaster(): Promise<VendorsSeedReport> {
  const report: VendorsSeedReport = { created: [], skipped: [] };
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const societyId = demo.societyId;
  const verifier = await demoChairmanId();
  for (const [i, d] of VENDORS.entries()) {
    const code = vendorCodeOf(i + 1);
    if (await Vendor.findOne({ where: { societyId, vendorCode: code }, paranoid: false })) {
      report.skipped.push(code);
      continue;
    }
    const bank = d.bank
      ? {
          bankStatus: 'VERIFIED' as const,
          bankAccountHolder: d.bank.holder,
          bankIfsc: d.bank.ifsc,
          bankAccountNumberEnc: encryptAccountNumber(societyId, d.bank.number),
          bankAccountLast4: last4(d.bank.number),
          bankAccountHash: accountNumberHash(d.bank.ifsc, d.bank.number),
          bankVerifiedBy: verifier,
          bankVerifiedAt: now(),
        }
      : {};
    await Vendor.create({
      societyId,
      codeSeq: i + 1,
      vendorCode: code,
      legalName: d.legalName,
      tradeName: d.tradeName,
      entityType: d.entityType,
      primaryCategory: d.category,
      gstRegistrationType: d.gstin ? 'REGULAR' : 'UNREGISTERED',
      gstin: d.gstin,
      pan: d.pan,
      contactName: d.contactName,
      mobile: d.mobile,
      city: 'Pune',
      stateCode: '27',
      defaultTdsSection: d.tds,
      paymentTermsDays: 30,
      kycDocuments: [],
      ...bank,
      createdBy: null,
      updatedBy: null,
    });
    report.created.push(code);
  }
  return report;
}

export async function seedContracts(): Promise<VendorsSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const societyId = demo.societyId;
  const title = 'Lift AMC 2026-27';
  if (await VendorContract.findOne({ where: { societyId, title } })) return { created: [], skipped: [title] };
  const vendor = await Vendor.findOne({ where: { societyId, vendorCode: vendorCodeOf(1) } });
  if (!vendor) return { created: [], skipped: [`${title}: VEN-0001 missing`] };
  await VendorContract.create({
    societyId,
    vendorId: vendor.id,
    contractRef: 'SGL/AMC/2026/014',
    title,
    contractType: 'AMC',
    scope: 'Monthly preventive maintenance of lifts 1 to 3, breakdown calls within 4 hours, parts extra.',
    startDate: '2026-04-01',
    endDate: '2027-03-31',
    valuePaise: 6_400_000,
    gstIncluded: false,
    billingCycle: 'QUARTERLY',
    installmentPaise: 1_600_000,
    slaResponseHours: 4,
    slaResolutionHours: 24,
    visitsPerYear: 12,
    reminderDays: '60,30,7',
    status: 'ACTIVE',
    activatedAt: now(),
    createdBy: null,
    updatedBy: null,
  });
  return { created: [title], skipped: [] };
}
