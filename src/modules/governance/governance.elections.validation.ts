import { z } from 'zod';
import { ELECTION_STATUSES, LIMITS, ROLL_STATES } from './governance.constants';
import {
  csvEnum,
  description,
  id,
  instant,
  page,
  paise,
  q,
  reason,
  sortBy,
  text,
  title,
  version,
  ymd,
} from './governance.validation';

/** Part 22.4 schemas: elections, nominations, officer desk, ballots, election proxies (8.7). */
export {
  idParam,
  voteParam,
  candidateParam,
  versionOnly,
  reasonBody,
  empty,
  proxyAppoint,
  proxyVerify,
} from './governance.validation';

const categoryKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,19}$/, 'Use capital letters, digits and _');
const seatCategories = z
  .array(
    z
      .object({
        key: categoryKey,
        label: text(LIMITS.categoryLabelMin, LIMITS.categoryLabelMax),
        seats: z.number().int().min(1).max(LIMITS.seatsMax),
      })
      .strict(),
  )
  .min(1)
  .max(LIMITS.seatCategoriesMax);
const voterRules = z
  .object({
    audience: z.enum(['OWNERS', 'RESIDENTS']),
    voteBasis: z.enum(['UNIT', 'MEMBER']),
    duesCleared: z.boolean(),
    maxDuesPaise: paise(LIMITS.maxDuesPaise),
  })
  .strict();
const candidateRules = z
  .object({
    ownersOnly: z.boolean(),
    duesCleared: z.boolean(),
    maxDuesPaise: paise(LIMITS.maxDuesPaise),
    minOwnershipMonths: z.number().int().min(0).max(LIMITS.minOwnershipMonthsMax),
    onePerFlat: z.boolean(),
    residingOnly: z.boolean(),
  })
  .strict();
const timeline = {
  nominationsOpenAt: instant,
  nominationsCloseAt: instant,
  scrutinyEndsAt: instant,
  withdrawalDeadlineAt: instant,
  pollingOpensAt: instant,
  pollingClosesAt: instant,
};
const electionFields = {
  title,
  description,
  totalSeats: z.number().int().min(LIMITS.seatsMin).max(LIMITS.seatsMax),
  seatCategories,
  returningOfficerUserId: id,
  voterRules: voterRules.optional(),
  candidateRules: candidateRules.optional(),
  ...timeline,
  termStartDate: ymd.nullable().optional(),
  termEndDate: ymd.nullable().optional(),
};
const termOk = (v: { termStartDate?: string | null; termEndDate?: string | null }) =>
  !v.termStartDate || !v.termEndDate || v.termEndDate > v.termStartDate;
export const electionCreate = z
  .object(electionFields)
  .strict()
  .refine(termOk, { message: 'The term must end after it starts', path: ['termEndDate'] });
export const electionPatch = z
  .object({
    version,
    ...Object.fromEntries(
      Object.entries(electionFields).map(([k, s]) => [k, (s as z.ZodTypeAny).optional()]),
    ),
  })
  .strict();
export const electionList = z
  .object({
    status: csvEnum(ELECTION_STATUSES).optional(),
    q: q.optional(),
    sortBy: sortBy(['pollingOpensAt', 'createdAt'] as const),
    ...page,
  })
  .strict();
export const rollList = z
  .object({ state: csvEnum(ROLL_STATES).optional(), q: q.optional(), ...page })
  .strict();
export const myElectionList = z.object(page).strict();
/** 22.4 addition (admin sponsor picker for paper nominations): `GET /elections/:id/sponsors?q=&limit=`. */
export const sponsorList = z
  .object({ q: q.optional(), limit: z.coerce.number().int().min(1).max(LIMITS.listLimitMax).default(20) })
  .strict();

// ------------------------------------------------------------------ nominations
const nominationFields = {
  unitId: id,
  seatCategoryKey: categoryKey,
  proposerUserId: id,
  seconderUserId: id,
  manifesto: z.string().trim().max(LIMITS.manifestoMax).nullable().optional(),
  photoFileId: id.nullable().optional(),
};
const sponsorsDiffer = (v: { proposerUserId: number; seconderUserId: number }) =>
  v.proposerUserId !== v.seconderUserId;
export const myNomination = z
  .object(nominationFields)
  .strict()
  .refine(sponsorsDiffer, { message: 'Proposer and seconder must differ', path: ['seconderUserId'] });
export const paperNomination = z
  .object({ ...nominationFields, candidateUserId: id, formFileId: id })
  .strict()
  .refine(sponsorsDiffer, { message: 'Proposer and seconder must differ', path: ['seconderUserId'] });
export const consent = z.object({ decision: z.enum(['CONSENT', 'DECLINE']) }).strict();

// ------------------------------------------------------------------ officer desk
/** README 3.4: ADD has its own route (`POST …/officer/roll`); `…/officer/roll/:voteId` takes REMOVE or RESTORE. */
export const rollAdd = z.object({ unitId: id, reason }).strict();
export const rollEdit = z.object({ action: z.enum(['REMOVE', 'RESTORE']), reason }).strict();
export const scrutinise = z
  .object({
    decision: z.enum(['ACCEPT', 'REJECT']),
    reason: text(LIMITS.reasonMin, LIMITS.scrutinyReasonMax).optional(),
  })
  .strict()
  .refine(v => v.decision === 'ACCEPT' || !!v.reason, {
    message: 'A reason is required when rejecting',
    path: ['reason'],
  });
export const tieBreak = z
  .object({ categoryKey, witnessName: text(LIMITS.witnessMin, LIMITS.witnessMax) })
  .strict();

// ------------------------------------------------------------------ ballot (BR-22-64)
export const ballot = z
  .object({
    choices: z
      .array(
        z.object({ seatCategoryKey: categoryKey, candidateIds: z.array(id).max(LIMITS.seatsMax) }).strict(),
      )
      .max(LIMITS.seatCategoriesMax)
      .refine(a => new Set(a.map(c => c.seatCategoryKey)).size === a.length, 'Each category once'),
    /** 22.4 addition: a verified proxy holder casts the principal's ballot by naming the principal's roll row (BR-22-72). */
    onBehalfOfVoteId: id.optional(),
  })
  .strict();
