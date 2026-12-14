import { idem } from '../../helpers/access';
import { placeholderFiles, nextPlaceholderFileId } from '../../../src/modules/societies/societies.ports';
import { registerCommunityBoards } from '../../../src/modules/community/community.boards.wire';
import { resetResident, residentWorld, type World } from '../../helpers/resident';

/** Part C test fixtures (listings, groups, lost and found). */
export type Client = World['owner']['c'];

export async function boardsWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM') {
  return residentWorld(plan);
}
export async function resetBoards(): Promise<void> {
  await resetResident();
  registerCommunityBoards();
}

/** A CLEAN COMMUNITY_PHOTO of the society uploaded by `userId`. */
export function photo(societyId: number, userId: number): number {
  const fileId = nextPlaceholderFileId();
  placeholderFiles.set(fileId, {
    fileId,
    societyId,
    purpose: 'COMMUNITY_PHOTO',
    name: 'a.jpg',
    contentType: 'image/jpeg',
    content: Buffer.from('x'),
    ownerUserId: userId,
    status: 'CLEAN',
  } as never);
  return fileId;
}

export const sell = (o: Record<string, unknown> = {}) => ({
  listingType: 'SELL',
  category: 'FURNITURE',
  title: 'Study table with drawer',
  description: 'Teak finish, 2 years old.',
  pricePaise: 300000,
  isNegotiable: true,
  itemCondition: 'GOOD',
  ...o,
});
export const found = (o: Record<string, unknown> = {}) => ({
  kind: 'FOUND',
  category: 'KEYS',
  title: 'Bunch of 3 keys with blue tag',
  description: 'Found near the clubhouse gate.',
  happenedOn: '2026-10-30',
  locationText: 'Near the gate',
  heldAtDesk: true,
  verificationNote: 'Brass bell on the ring',
  ...o,
});

export async function post(c: Client, path: string, body: unknown, expectStatus = 201) {
  const r = await c('post', path, body, { headers: idem() });
  if (r.status !== expectStatus) throw new Error(`${path} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}
