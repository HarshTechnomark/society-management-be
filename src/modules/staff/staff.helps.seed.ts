import { Op } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, Resident, SocietyMember, Unit, UnitResident } from '../../models';
import { now } from '../../lib/clock';
import { entitlements } from '../subscriptions/subscriptions.public';
import { ENT, type HelpType } from './staff.constants';
import { recomputeRating } from './staff.reviews.service';
import { demoSocietyId, type StaffSeedReport } from './staff.seed';
import { newPasscode, staffTx } from './staff.shared';
import { addDaysYmd, todayIn } from './staff.time';

/**
 * Part 20.2 demo seed (7.10, `sky-heights` only): 12 domestic helps linked to 20 flats (cook Sunita Pawar on 3 flats, six helps on 2 flats,
 * five on 1), all ACTIVE with links started 120 days ago, added by each flat's resident (else the society's first member); and 5 PUBLISHED
 * reviews (Premium only). Idempotent (skipped when the society already has helps / reviews); development only.
 */
const HELPS: { name: string; helpType: HelpType; mobile: string; flats: number; slot: [string, string] }[] = [
  { name: 'Sunita Pawar', helpType: 'COOK', mobile: '9820011221', flats: 3, slot: ['07:00', '08:30'] },
  { name: 'Lata Shinde', helpType: 'MAID', mobile: '9820011222', flats: 2, slot: ['08:00', '09:30'] },
  { name: 'Asha Gaikwad', helpType: 'MAID', mobile: '9820011223', flats: 2, slot: ['09:30', '11:00'] },
  { name: 'Manoj Kumar', helpType: 'DRIVER', mobile: '9820011224', flats: 2, slot: ['08:30', '18:30'] },
  { name: 'Rekha Jadhav', helpType: 'NANNY', mobile: '9820011225', flats: 2, slot: ['09:00', '17:00'] },
  { name: 'Savita More', helpType: 'COOK', mobile: '9820011226', flats: 2, slot: ['18:00', '19:30'] },
  { name: 'Ganesh Patil', helpType: 'CAR_CLEANER', mobile: '9820011227', flats: 2, slot: ['06:00', '06:30'] },
  {
    name: 'Meena Kamble',
    helpType: 'ELDERLY_CARE',
    mobile: '9820011228',
    flats: 1,
    slot: ['10:00', '16:00'],
  },
  { name: 'Raju Dhobi', helpType: 'LAUNDRY', mobile: '9820011229', flats: 1, slot: ['11:00', '11:30'] },
  { name: 'Priya Nair', helpType: 'TUTOR', mobile: '9820011230', flats: 1, slot: ['17:00', '18:00'] },
  { name: 'Kavita Salve', helpType: 'MAID', mobile: '9820011231', flats: 1, slot: ['07:30', '09:00'] },
  { name: 'Shanta Bhosale', helpType: 'OTHER', mobile: '9820011232', flats: 1, slot: ['12:00', '13:00'] },
];
/** 5 PUBLISHED reviews (7.10): one per help (the first 5 helps with a link), text that fits her help type. */
const REVIEW_STARS = [5, 4, 5, 4, 3] as const;
const REVIEW_TEXT: Record<HelpType, string | null> = {
  COOK: 'Very good cook, always on time',
  MAID: 'Clean work and polite',
  DRIVER: 'Reliable and careful driver',
  NANNY: 'Good with children',
  CAR_CLEANER: 'Car is spotless every morning',
  ELDERLY_CARE: 'Patient and caring with my mother',
  LAUNDRY: 'Clothes come back neatly ironed',
  TUTOR: 'Explains maths patiently',
  OTHER: null,
} as Record<HelpType, string | null>;

export async function seedHelps(): Promise<StaffSeedReport> {
  const s = await demoSocietyId();
  if ('skipped' in s) return { created: [], skipped: [s.skipped] };
  const societyId = s.societyId;
  if (!(await entitlements.isFeatureOn(societyId, ENT.workerMaster as never)))
    return { created: [], skipped: ['plan has no staff.worker_master'] };
  if (await DomesticHelp.count({ where: { societyId }, paranoid: false }))
    return { created: [], skipped: ['helps already present'] };
  const need = HELPS.reduce((a, h) => a + h.flats, 0);
  const allFlats = await Unit.findAll({
    where: { societyId, unitType: 'FLAT', status: 'ACTIVE' },
    order: [['id', 'ASC']],
  });
  if (allFlats.length < need)
    return { created: [], skipped: [`needs ${need} flats, found ${allFlats.length}`] };
  const links = await UnitResident.findAll({
    where: { societyId, unitId: { [Op.in]: allFlats.map(f => f.id!) }, toDate: null, isResiding: true },
    order: [['id', 'ASC']],
  });
  const residents = await Resident.findAll({
    where: {
      societyId,
      id: { [Op.in]: [...new Set(links.map(l => l.residentId))] },
      userId: { [Op.ne]: null },
    },
    attributes: ['id', 'userId'],
  });
  const userOfResident = new Map(residents.map(r => [r.id!, r.userId!]));
  const adderOf = new Map<number, number>();
  for (const l of links) {
    const u = userOfResident.get(l.residentId);
    if (u && !adderOf.has(l.unitId)) adderOf.set(l.unitId, u);
  }
  // flats with a resident login are linked first, one to each help in turn (first flat of each help), so resident-added links and the
  // seeded reviews have real authors and spread over different helps; the rest are filled in id order
  const withLogin = allFlats.filter(f => adderOf.has(f.id!));
  const rest = allFlats.filter(f => !adderOf.has(f.id!));
  const flats: Unit[] = [];
  const firstSlot = new Set<number>();
  {
    let at = 0;
    for (const h of HELPS) {
      firstSlot.add(at);
      at += h.flats;
    }
  }
  const login = [...withLogin];
  for (let i = 0; i < need; i++)
    flats.push((firstSlot.has(i) && login.length ? login.shift() : (rest.shift() ?? login.shift()))!);
  const member = await SocietyMember.findOne({ where: { societyId }, order: [['id', 'ASC']] });
  const fallback = member?.userId ?? null;
  const today = todayIn(now());
  const startDate = addDaysYmd(today, -120);
  let next = 0;
  let linkCount = 0;
  await staffTx(async t => {
    for (const h of HELPS) {
      const sealed = await newPasscode(t, societyId, 'HELP');
      const help = await DomesticHelp.create(
        {
          societyId,
          name: h.name,
          mobile: h.mobile,
          gender:
            h.helpType === 'DRIVER' || h.helpType === 'CAR_CLEANER' || h.helpType === 'LAUNDRY'
              ? 'MALE'
              : 'FEMALE',
          helpType: h.helpType,
          status: 'ACTIVE',
          addedVia: 'ADMIN',
          passcodeLookup: sealed.passcodeLookup,
          passcodeEnc: sealed.passcodeEnc,
          createdBy: fallback,
          updatedBy: fallback,
        },
        { transaction: t },
      );
      for (let i = 0; i < h.flats; i++) {
        const unitId = flats[next++]!.id!;
        const resident = adderOf.get(unitId);
        const addedByUserId = resident ?? fallback;
        if (!addedByUserId) continue;
        await DomesticHelpUnit.create(
          {
            societyId,
            domesticHelpId: help.id,
            unitId,
            status: 'ACTIVE',
            workDaysMask: h.helpType === 'TUTOR' ? 62 : 126,
            slot1From: `${h.slot[0]}:00`,
            slot1To: `${h.slot[1]}:00`,
            notifyOnEntry: true,
            notifyOnExit: h.helpType === 'NANNY',
            absenceAlert: true,
            startDate,
            addedVia: resident ? 'RESIDENT' : 'ADMIN',
            addedByUserId,
            createdBy: addedByUserId,
            updatedBy: addedByUserId,
          },
          { transaction: t },
        );
        linkCount++;
      }
    }
  });
  return { created: [`${HELPS.length} helps`, `${linkCount} flat links`], skipped: [] };
}

export async function seedReviews(): Promise<StaffSeedReport> {
  const s = await demoSocietyId();
  if ('skipped' in s) return { created: [], skipped: [s.skipped] };
  const societyId = s.societyId;
  if (!(await entitlements.isFeatureOn(societyId, ENT.reviews as never)))
    return { created: [], skipped: ['plan has no staff.rate_and_review_help'] };
  if (await DomesticHelpUnit.count({ where: { societyId, reviewStatus: { [Op.ne]: null } } }))
    return { created: [], skipped: ['reviews already present'] };
  // one link per help, resident-added links first (their adder is the author); otherwise the flat's resident login, else no author
  const active = await DomesticHelpUnit.findAll({
    where: { societyId, status: 'ACTIVE' },
    include: [
      { model: DomesticHelp, as: 'help', where: { status: 'ACTIVE' }, attributes: ['id', 'helpType'] },
    ],
    order: [['id', 'ASC']],
  });
  const ranked = [
    ...active.filter(l => l.addedVia === 'RESIDENT'),
    ...active.filter(l => l.addedVia !== 'RESIDENT'),
  ];
  const seen = new Set<number>();
  const links = ranked
    .filter(l => !seen.has(l.domesticHelpId) && !!seen.add(l.domesticHelpId))
    .slice(0, REVIEW_STARS.length);
  if (!links.length) return { created: [], skipped: ['no help links (seed helps first)'] };
  const authorOf = await residentLogins(
    societyId,
    links.filter(l => l.addedVia !== 'RESIDENT').map(l => l.unitId),
  );
  const at = now().getTime();
  await staffTx(async t => {
    for (const [i, l] of links.entries()) {
      const helpType = (l as unknown as { help: DomesticHelp }).help.helpType as HelpType;
      await l.update(
        {
          ratingStars: REVIEW_STARS[i]!,
          reviewText: REVIEW_TEXT[helpType] ?? null,
          reviewStatus: 'PUBLISHED',
          reviewedByUserId: l.addedVia === 'RESIDENT' ? l.addedByUserId : (authorOf.get(l.unitId) ?? null),
          reviewedAt: new Date(at - (i + 3) * 86_400_000),
          version: l.version + 1,
        },
        { transaction: t },
      );
    }
    for (const id of new Set(links.map(l => l.domesticHelpId))) await recomputeRating(t, id);
  });
  return { created: [`${links.length} published reviews`], skipped: [] };
}

/** Flat → user id of a residing resident with a login. */
async function residentLogins(societyId: number, unitIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!unitIds.length) return out;
  const links = await UnitResident.findAll({
    where: { societyId, unitId: { [Op.in]: unitIds }, toDate: null, isResiding: true },
    order: [['id', 'ASC']],
  });
  const residents = await Resident.findAll({
    where: { societyId, id: { [Op.in]: links.map(l => l.residentId) }, userId: { [Op.ne]: null } },
    attributes: ['id', 'userId'],
  });
  const user = new Map(residents.map(r => [r.id!, r.userId!]));
  for (const l of links)
    if (user.has(l.residentId) && !out.has(l.unitId)) out.set(l.unitId, user.get(l.residentId)!);
  return out;
}
