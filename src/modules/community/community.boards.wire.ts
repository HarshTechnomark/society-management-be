import { setAccessPorts } from '../access-control/access-control.ports';
import { setAuthPorts } from '../auth/auth.ports';
import { registerCommunityTemplates } from './community.notify.templates';
import { registerCommunityExports } from './community.export';
import { registerCommunityPurge } from './community.purge';
import { registerBoardJobs } from './community.boards.jobs';
import { communityHooks } from './community.public';

/**
 * PART C start-up wiring (README 7): the 37 templates of section 10, the export provider, the purge handler (order 190), the jobs
 * `expire-listings`, `lostfound-expire`, `counter-repair`, `retention`, and the hooks of 8.24 (module 03 `endMember`, module 02 account
 * deletion). Called from `registerCommunity()` (`community.register.ts`); idempotent (tests call it in every `beforeEach`).
 */
export function registerCommunityBoards(): void {
  registerCommunityTemplates();
  registerCommunityExports();
  registerCommunityPurge();
  registerBoardJobs();
  setAccessPorts({ community: { onMemberEnded: communityHooks.onMemberEnded } });
  setAuthPorts({ communityHooks: { onUserAnonymised: communityHooks.onUserAnonymised } });
}
