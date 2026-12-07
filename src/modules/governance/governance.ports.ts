import type { Transaction } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { UnprocessableError } from '../../utils/errors';
import { nextPlaceholderFileId, placeholderFiles } from '../societies/societies.ports';
import { ERR, FILE_PURPOSE, FILE_RULES } from './governance.constants';

/**
 * What module 22 needs from modules that are not built, behind one seam so tests can replace a call (same pattern as `vendors.ports.ts`).
 * Built modules (03, 04, 05, 08, 09, 10, 11, 14, 16) are imported directly where needed.
 *
 * - `files` (module 01; NEW purpose `GOVERNANCE_DOCUMENT`): placeholder over the module 05 memory store (`placeholderFiles`).
 * - `documents` (module 23, NOT BUILT): `fileFromSource` registers the notice / minutes / election report PDFs. Stub returns fake ids.
 * - `compliance` (module 23, NOT BUILT): `completeFromSource` when AGM minutes are approved. Stub returns a fake occurrence id.
 * - `renderer`: notice, minutes and election report PDFs. Stub returns the smallest valid PDF.
 */
export type GovernanceFileOwner =
  'meeting' | 'agenda_item' | 'meeting_attendee' | 'poll_vote' | 'election_vote' | 'election_candidate';

export interface GovernanceFilesPort {
  /** CLEAN `GOVERNANCE_DOCUMENT` files of the society not linked elsewhere; else `422 FILE_NOT_LINKABLE`. */
  link(
    ctx: Ctx,
    fileIds: number[],
    owner: GovernanceFileOwner,
    ownerId: number,
    t: Transaction,
    field?: string,
  ): Promise<void>;
  unlink(owner: GovernanceFileOwner, ownerId: number, fileIds?: number[]): Promise<void>;
  list(owner: GovernanceFileOwner, ownerId: number): number[];
  meta(fileIds: number[]): Promise<{ id: number; name: string; contentType: string; status: string }[]>;
  downloadUrl(fileId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null>;
  storeSystemFile(input: {
    societyId: number;
    name: string;
    content: Buffer;
    contentType: string;
    ownerUserId: number | null;
  }): Promise<{ fileId: number }>;
}
export interface GovernanceDocumentsPort {
  fileFromSource(
    ctx: Ctx,
    input: {
      sourceModule: '22';
      sourceType: 'MEETING_NOTICE' | 'MINUTES' | 'ELECTION_REPORT';
      sourceId: number;
      title: string;
      fileId: number;
      category: 'GOVERNANCE';
      visibility: 'MEMBERS' | 'COMMITTEE';
    },
    t: Transaction | null,
  ): Promise<{ documentId: number; versionNo: number }>;
  /** Part 22.2 addition: a short-lived URL of the latest version of a document (minutes PDF download); null when unknown. */
  downloadUrl(documentId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null>;
}
export interface GovernanceCompliancePort {
  completeFromSource(
    ctx: Ctx,
    input: {
      itemType: 'AGM';
      completedOn: string;
      reference?: string;
      evidenceDocumentId?: number;
      note?: string;
      sourceModule: '22';
    },
    t: Transaction,
  ): Promise<{ occurrenceId: number } | null>;
}
export interface GovernanceRendererPort {
  noticePdf(input: { societyId: number; meetingId: number; model: Record<string, unknown> }): Promise<Buffer>;
  minutesPdf(input: {
    societyId: number;
    meetingId: number;
    model: Record<string, unknown>;
  }): Promise<Buffer>;
  electionReportPdf(input: {
    societyId: number;
    electionId: number;
    model: Record<string, unknown>;
  }): Promise<Buffer>;
}
export interface GovernancePorts {
  files: GovernanceFilesPort;
  documents: GovernanceDocumentsPort;
  compliance: GovernanceCompliancePort;
  renderer: GovernanceRendererPort;
}
export type GovernancePortName = keyof GovernancePorts;

export interface GovernancePortCall {
  fn: string;
  input: unknown;
  t?: Transaction | null;
}
/** Every call a placeholder or stub received (tests assert the calls and that they ran in the caller's transaction). */
export const governancePortCalls: GovernancePortCall[] = [];
const record = (fn: string, input: unknown, t?: Transaction | null) => {
  governancePortCalls.push({ fn, input, t });
};
/** `owner:ownerId` → file ids of the placeholder. */
export const placeholderGovernanceLinks = new Map<string, number[]>();
const linkKey = (o: GovernanceFileOwner, id: number) => `${o}:${id}`;
let fakeDocumentId = 22_000;
/** Placeholder documents: documentId → file id of its latest version (part 22.2 addition). */
const placeholderDocumentFiles = new Map<number, number>();
let fakeOccurrenceId = 22_000;
const tinyPdf = (title: string) => Buffer.from(`%PDF-1.4\n% ${title.replace(/[^\x20-\x7e]/g, '?')}\n%%EOF\n`);
const notLinkable = (field: string) =>
  new UnprocessableError(ERR.fileNotLinkable, 'This file cannot be attached here', [
    { field, message: 'Upload the file again' },
  ]);
const RULE = FILE_RULES[FILE_PURPOSE.document];

export const defaultGovernancePorts: GovernancePorts = {
  files: {
    async link(ctx, fileIds, owner, ownerId, t, field = 'fileIds') {
      record('files.link', { fileIds, owner, ownerId }, t);
      const key = linkKey(owner, ownerId);
      const current = placeholderGovernanceLinks.get(key) ?? [];
      for (const fid of fileIds) {
        if (current.includes(fid)) continue;
        const f = placeholderFiles.get(fid);
        const elsewhere = [...placeholderGovernanceLinks.entries()].some(
          ([k, ids]) => k !== key && ids.includes(fid),
        );
        const badType =
          !!f &&
          (!(RULE.types as readonly string[]).includes(f.contentType.split(';')[0]!.trim().toLowerCase()) ||
            (f.content?.length ?? 0) > RULE.maxBytes);
        if (
          !f ||
          f.societyId !== ctx.society?.id ||
          f.status !== 'CLEAN' ||
          f.purpose !== FILE_PURPOSE.document ||
          elsewhere ||
          badType
        )
          throw notLinkable(field);
      }
      placeholderGovernanceLinks.set(key, [...new Set([...current, ...fileIds])]);
    },
    async unlink(owner, ownerId, fileIds) {
      record('files.unlink', { owner, ownerId, fileIds });
      const key = linkKey(owner, ownerId);
      if (!fileIds) return void placeholderGovernanceLinks.delete(key);
      placeholderGovernanceLinks.set(
        key,
        (placeholderGovernanceLinks.get(key) ?? []).filter(id => !fileIds.includes(id)),
      );
    },
    list: (owner, ownerId) => placeholderGovernanceLinks.get(linkKey(owner, ownerId)) ?? [],
    async meta(fileIds) {
      return fileIds
        .map(id => placeholderFiles.get(id))
        .filter((f): f is NonNullable<typeof f> => !!f)
        .map(f => ({ id: f.fileId, name: f.name, contentType: f.contentType, status: f.status }));
    },
    async downloadUrl(fileId, ttlMinutes) {
      const f = placeholderFiles.get(fileId);
      if (!f || f.status !== 'CLEAN') return null;
      return { url: `/api/v1/dev/files/${fileId}`, expiresAt: addMinutes(now(), ttlMinutes) };
    },
    async storeSystemFile(input) {
      const fileId = nextPlaceholderFileId();
      placeholderFiles.set(fileId, {
        fileId,
        societyId: input.societyId,
        purpose: FILE_PURPOSE.document,
        name: input.name,
        contentType: input.contentType,
        content: input.content,
        ownerUserId: input.ownerUserId,
        status: 'CLEAN',
      } as never);
      record('files.storeSystemFile', { societyId: input.societyId, name: input.name, fileId });
      return { fileId };
    },
  },
  documents: {
    async fileFromSource(_ctx, input, t) {
      record('documents.fileFromSource', input, t);
      const documentId = ++fakeDocumentId;
      placeholderDocumentFiles.set(documentId, input.fileId);
      return { documentId, versionNo: 1 };
    },
    async downloadUrl(documentId, ttlMinutes) {
      const fileId = placeholderDocumentFiles.get(documentId);
      return fileId ? defaultGovernancePorts.files.downloadUrl(fileId, ttlMinutes) : null;
    },
  },
  compliance: {
    async completeFromSource(_ctx, input, t) {
      record('compliance.completeFromSource', input, t);
      return { occurrenceId: ++fakeOccurrenceId };
    },
  },
  renderer: {
    async noticePdf(input) {
      record('renderer.noticePdf', { societyId: input.societyId, meetingId: input.meetingId });
      return tinyPdf(`Notice ${input.meetingId}`);
    },
    async minutesPdf(input) {
      record('renderer.minutesPdf', { societyId: input.societyId, meetingId: input.meetingId });
      return tinyPdf(`Minutes ${input.meetingId}`);
    },
    async electionReportPdf(input) {
      record('renderer.electionReportPdf', { societyId: input.societyId, electionId: input.electionId });
      return tinyPdf(`Election ${input.electionId}`);
    },
  },
};

let current: GovernancePorts = defaultGovernancePorts;
const replaced = new Set<GovernancePortName>();
export const governancePorts = (): GovernancePorts => current;

/** Replace some functions of some ports (the owner module at start-up, or tests). Pass nothing to restore the defaults. */
export function setGovernancePorts(p?: { [K in keyof GovernancePorts]?: Partial<GovernancePorts[K]> }): void {
  if (!p) {
    current = defaultGovernancePorts;
    replaced.clear();
    return;
  }
  const next = { ...current } as GovernancePorts;
  for (const k of Object.keys(p) as GovernancePortName[]) {
    (next as unknown as Record<string, unknown>)[k] = { ...current[k], ...p[k] };
    replaced.add(k);
  }
  current = next;
}
/** Ports still on the placeholder (modules 01 files and 23 are not built). */
export const fakeGovernancePortsInUse = (): GovernancePortName[] =>
  (['files', 'documents', 'compliance'] as GovernancePortName[]).filter(n => !replaced.has(n));
/** Production warns (never throws: modules 01 files and 23 are not built yet and the module must still boot). */
export function assertGovernancePortsReady(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'production') return;
  const fakes = fakeGovernancePortsInUse();
  if (fakes.length) logger.warn({ ports: fakes }, 'governance ports still use the placeholder in production');
}
