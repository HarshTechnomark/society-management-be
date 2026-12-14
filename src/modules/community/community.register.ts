import { registerCommunityFeed } from './community.feed.wire';
import { registerCommunityEvents } from './community.events.wire';
import { registerCommunityBoards } from './community.boards.wire';

/**
 * Start-up hook of module 26, called from `server.ts` and `worker.ts`. Each part registers its own jobs, templates, export provider, purge
 * handler and hooks in its wire file (README 7), so no part edits this file. Idempotent.
 */
export function registerCommunity(): void {
  registerCommunityFeed(); // part A
  registerCommunityEvents(); // part B
  registerCommunityBoards(); // part C
}
