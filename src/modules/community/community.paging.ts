import { ValidationError } from '../../utils/errors';

/**
 * Opaque cursors of the feed, comment and gallery lists (8.0 `CursorPage<T>`): base64url of `<sortValue>|<id>`. The sort value is an ISO
 * time (`publishedAt`, `createdAt`) or a number. A cursor that does not decode is `400 VALIDATION_FAILED` on `cursor`.
 */
export interface Cursor {
  value: string;
  id: number;
}
export const encodeCursor = (value: Date | string | number, id: number): string =>
  Buffer.from(`${value instanceof Date ? value.toISOString() : String(value)}|${Number(id)}`).toString(
    'base64url',
  );

export function decodeCursor(cursor: string | undefined | null): Cursor | null {
  if (!cursor) return null;
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const i = raw.lastIndexOf('|');
  const id = Number(raw.slice(i + 1));
  if (i <= 0 || !Number.isSafeInteger(id) || id <= 0)
    throw new ValidationError([{ field: 'cursor', message: 'This cursor is not valid' }]);
  return { value: raw.slice(0, i), id };
}

/** Spec 8.0 `Page<T>`: every page list answers `ok(res, page(items, q.page, q.limit, total))` (README D1). */
export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}
export const page = <T>(items: T[], pageNo: number, limit: number, total: number): Page<T> => ({
  items,
  page: pageNo,
  limit,
  total,
});
/** Spec 8.0 `CursorPage<T>`: feed, comments and gallery answer `ok(res, cursorPage(items, nextCursor))`. */
export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}
export const cursorPage = <T>(items: T[], nextCursor: string | null): CursorPage<T> => ({
  items,
  nextCursor,
});
