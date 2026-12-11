import { ResidentPreference, Society, Unit, UnitResident, Resident, User } from '../src/models';

/**
 * Module 25 seed (section 16): `resident_preferences` for the demo resident accounts. Idempotent: a user that already has a
 * row is skipped. Meera Iyer (B-302, Sky Heights) reads the app in Hindi with normal text; Rajesh Kulkarni (A-501 Sky Heights
 * and B-203 Green Park, two societies) keeps English and gets a default flat per society; Arjun Shah (C-104) uses simple mode.
 */
const DEMO: {
  mobile: string;
  language: string | null;
  textSize: 'NORMAL' | 'LARGE';
  simpleMode: boolean;
  defaults: { slug: string; flat: string }[];
}[] = [
  {
    mobile: '9820022222',
    language: 'hi-IN',
    textSize: 'NORMAL',
    simpleMode: false,
    defaults: [{ slug: 'sky-heights', flat: 'B-302' }],
  },
  {
    mobile: '9820011111',
    language: null,
    textSize: 'NORMAL',
    simpleMode: false,
    defaults: [
      { slug: 'sky-heights', flat: 'A-501' },
      { slug: 'green-park', flat: 'B-203' },
    ],
  },
  { mobile: '9820033333', language: null, textSize: 'LARGE', simpleMode: true, defaults: [] },
];

export interface ResidentAppSeedReport {
  created: string[];
  skipped: string[];
}

/** The unit id of `flat` in society `slug` when `userId` holds an open link to it (else null). */
async function heldUnit(
  userId: number,
  slug: string,
  flat: string,
): Promise<{ societyId: number; unitId: number } | null> {
  const society = await Society.findOne({ where: { slug } });
  if (!society) return null;
  const unit = await Unit.findOne({ where: { societyId: society.id, label: flat } });
  const resident = await Resident.findOne({ where: { societyId: society.id, userId } });
  if (!unit || !resident) return null;
  const link = await UnitResident.findOne({
    where: { unitId: unit.id, residentId: resident.id, toDate: null },
  });
  return link ? { societyId: society.id!, unitId: unit.id! } : null;
}

export async function seedResidentApp(): Promise<ResidentAppSeedReport> {
  const report: ResidentAppSeedReport = { created: [], skipped: [] };
  for (const d of DEMO) {
    const user = await User.findOne({ where: { mobile: d.mobile } });
    if (!user) {
      report.skipped.push(`${d.mobile} (no user)`);
      continue;
    }
    if (await ResidentPreference.findOne({ where: { userId: user.id } })) {
      report.skipped.push(user.name ?? d.mobile);
      continue;
    }
    const defaults: Record<string, number> = {};
    for (const x of d.defaults) {
      const held = await heldUnit(user.id!, x.slug, x.flat);
      if (held) defaults[String(held.societyId)] = held.unitId;
    }
    await ResidentPreference.create({
      userId: user.id!,
      language: d.language,
      textSize: d.textSize,
      simpleMode: d.simpleMode,
      defaultUnitBySociety: defaults,
      dismissedTips: d.simpleMode ? ['installApp'] : [],
      lastSeenVersions: { whatsNew: '2026.10' },
    } as never);
    report.created.push(user.name ?? d.mobile);
  }
  return report;
}
