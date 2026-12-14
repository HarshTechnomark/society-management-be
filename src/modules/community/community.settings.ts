import { settings } from '../society-setup/society-setup.public';
import {
  SETTING,
  type GroupCreateMode,
  type ListingApprovalMode,
  type PostApprovalMode,
  type ResidentEventsMode,
} from './community.constants';

/** The `community.*` settings of section 7.11, typed. Read once per request with `communitySettings(societyId)` (module 08 cache). */
export interface CommunitySettings {
  tenantsCanPost: boolean;
  familyCanPost: boolean;
  postApprovalMode: PostApprovalMode;
  listingApprovalMode: ListingApprovalMode;
  residentEventsMode: ResidentEventsMode;
  groupCreateMode: GroupCreateMode;
  autoHideReportUnits: number;
  blockedWords: string[];
  maskPhoneNumbers: boolean;
  postsPerHour: number;
  commentsPerHour: number;
  listingsPerDay: number;
  reportsPerDay: number;
  listingExpiryDays: number;
  lostFoundExpiryDays: number;
  eventReminderHours: number;
  eventGalleryDays: number;
  eventChargeHeadKey: string | null;
  showFlatLabel: boolean;
  showAttendeesToResidents: boolean;
}

const KEYS = Object.values(SETTING);
const short = (k: string) => k.slice('community.'.length) as keyof CommunitySettings;

export async function communitySettings(societyId: number): Promise<CommunitySettings> {
  const raw = await settings.getMany(societyId, KEYS);
  const out = {} as Record<string, unknown>;
  for (const k of KEYS) out[short(k)] = raw[k];
  return out as unknown as CommunitySettings;
}
