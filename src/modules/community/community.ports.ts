import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { placeholderFiles } from '../societies/societies.ports';
import { FILE_PURPOSE, FILE_RULES, LIMITS, type CommunityFileOwner } from './community.constants';
import { fileNotLinkable } from './community.errors';

/**
 * Module 01 files for module 26 (NEW purpose `COMMUNITY_PHOTO`, BR-26-10, 60) behind one seam, the same pattern as `governance.ports.ts`:
 * the default is the placeholder over the module 05 memory store (`placeholderFiles`) until module 01's file service exists. Parts A, B and C
 * share this port (posts, gallery posts, event covers, listings, lost and found items). Other modules' services (11, 12, 18) are called
 * through each part's own port file, not here.
 *
 * `link` runs inside the create or edit transaction: a file must exist, be CLEAN, of this society, purpose `COMMUNITY_PHOTO`, an allowed
 * image type within 5 MB, uploaded by the caller, and not linked to another item; else `422 FILE_NOT_LINKABLE`. Re-linking the same
 * file to the same item is a no-op, so an edit passes its whole new list (`replace`). The placeholder records links after commit.
 */
export interface CommunityFilesPort {
  link(
    ctx: Ctx,
    fileIds: readonly number[],
    owner: CommunityFileOwner,
    ownerId: number,
    t: Transaction,
    field?: string,
  ): Promise<void>;
  /** Edit: the item's photo list becomes `fileIds` (new ones linked, dropped ones unlinked). */
  replace(
    ctx: Ctx,
    fileIds: readonly number[],
    owner: CommunityFileOwner,
    ownerId: number,
    t: Transaction,
    field?: string,
  ): Promise<void>;
  unlink(owner: CommunityFileOwner, ownerId: number, fileIds?: readonly number[]): Promise<void>;
  list(owner: CommunityFileOwner, ownerId: number): number[];
  /** 5-minute URL; call ONLY after the item's visibility check (BR-26-60). Null when the file is gone. */
  downloadUrl(fileId: number, ttlMinutes?: number): Promise<{ url: string; expiresAt: Date } | null>;
  /** Retention and purge (BR-26-70, 13.4). */
  deleteForRetention(fileIds: readonly number[]): Promise<number>;
}
export interface CommunityPorts {
  files: CommunityFilesPort;
}

export interface CommunityPortCall {
  fn: string;
  input: unknown;
  t?: Transaction | null;
}
/** Every call the placeholder received (tests assert the calls and the caller's transaction). */
export const communityPortCalls: CommunityPortCall[] = [];
/** `owner:ownerId` → linked file ids of the placeholder. */
export const placeholderCommunityLinks = new Map<string, number[]>();
const key = (o: CommunityFileOwner, id: number) => `${o}:${Number(id)}`;
const RULE = FILE_RULES[FILE_PURPOSE.photo];

function assertLinkable(ctx: Ctx, fid: number, k: string, field: string): void {
  const f = placeholderFiles.get(fid);
  const elsewhere = [...placeholderCommunityLinks.entries()].some(
    ([kk, ids]) => kk !== k && ids.includes(fid),
  );
  const type = f?.contentType.split(';')[0]!.trim().toLowerCase() ?? '';
  if (
    !f ||
    f.societyId !== ctx.society?.id ||
    f.status !== 'CLEAN' ||
    f.purpose !== FILE_PURPOSE.photo ||
    !(RULE.types as readonly string[]).includes(type) ||
    (f.content?.length ?? 0) > RULE.maxBytes ||
    (f.ownerUserId !== null && f.ownerUserId !== ctx.user?.id) ||
    elsewhere
  )
    throw fileNotLinkable(field);
}

export const defaultCommunityPorts: CommunityPorts = {
  files: {
    async link(ctx, fileIds, owner, ownerId, t, field = 'photoFileIds') {
      communityPortCalls.push({ fn: 'files.link', input: { fileIds: [...fileIds], owner, ownerId }, t });
      const k = key(owner, ownerId);
      const current = placeholderCommunityLinks.get(k) ?? [];
      for (const fid of fileIds) if (!current.includes(fid)) assertLinkable(ctx, fid, k, field);
      const next = [...new Set([...current, ...fileIds])];
      t.afterCommit(() => void placeholderCommunityLinks.set(k, next));
    },
    async replace(ctx, fileIds, owner, ownerId, t, field = 'photoFileIds') {
      communityPortCalls.push({ fn: 'files.replace', input: { fileIds: [...fileIds], owner, ownerId }, t });
      const k = key(owner, ownerId);
      const current = placeholderCommunityLinks.get(k) ?? [];
      for (const fid of fileIds) if (!current.includes(fid)) assertLinkable(ctx, fid, k, field);
      const next = [...new Set(fileIds)];
      t.afterCommit(() => void placeholderCommunityLinks.set(k, next));
    },
    async unlink(owner, ownerId, fileIds) {
      communityPortCalls.push({ fn: 'files.unlink', input: { owner, ownerId, fileIds } });
      const k = key(owner, ownerId);
      if (!fileIds) return void placeholderCommunityLinks.delete(k);
      placeholderCommunityLinks.set(
        k,
        (placeholderCommunityLinks.get(k) ?? []).filter(id => !fileIds.includes(id)),
      );
    },
    list: (owner, ownerId) => placeholderCommunityLinks.get(key(owner, ownerId)) ?? [],
    async downloadUrl(fileId, ttlMinutes = LIMITS.photoUrlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
    },
    async deleteForRetention(fileIds) {
      communityPortCalls.push({ fn: 'files.deleteForRetention', input: { fileIds: [...fileIds] } });
      let n = 0;
      for (const id of fileIds) {
        const f = placeholderFiles.get(id);
        if (f && f.status !== 'DELETED') {
          f.status = 'DELETED';
          n++;
        }
        for (const [k, ids] of placeholderCommunityLinks)
          if (ids.includes(id))
            placeholderCommunityLinks.set(
              k,
              ids.filter(x => x !== id),
            );
      }
      return n;
    },
  },
};

let current: CommunityPorts = defaultCommunityPorts;
export const communityPorts = (): CommunityPorts => current;
/** Replace some functions (module 01 at start-up, or tests). Pass nothing to restore the placeholder. */
export function setCommunityPorts(p?: { [K in keyof CommunityPorts]?: Partial<CommunityPorts[K]> }): void {
  if (!p) {
    current = defaultCommunityPorts;
    return;
  }
  const next = { ...current } as CommunityPorts;
  for (const k of Object.keys(p) as (keyof CommunityPorts)[])
    (next as unknown as Record<string, unknown>)[k] = { ...current[k], ...p[k] };
  current = next;
}
/** Tests: forget links and calls. */
export function resetCommunityPorts(): void {
  setCommunityPorts();
  placeholderCommunityLinks.clear();
  communityPortCalls.length = 0;
}

/** `PhotoDto[]` (8.0) of an item the caller may see (call after the visibility check). Files that are gone are left out. */
export async function photoDtos(
  fileIds: readonly number[] | null | undefined,
): Promise<{ fileId: number; url: string; expiresAt: string }[]> {
  const out: { fileId: number; url: string; expiresAt: string }[] = [];
  for (const fid of fileIds ?? []) {
    const u = await communityPorts().files.downloadUrl(Number(fid));
    if (u) out.push({ fileId: Number(fid), url: u.url, expiresAt: u.expiresAt.toISOString() });
  }
  return out;
}
