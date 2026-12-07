import { Router } from 'express';
import { governanceMeetingRoutes } from './governance.meetings.routes';
import { governanceConductRoutes } from './governance.conduct.routes';
import { governancePollRoutes } from './governance.polls.routes';
import { governanceElectionRoutes } from './governance.elections.routes';
import { governanceHomeRoutes } from './governance.home.routes';

/**
 * Module 22 router, mounted ONCE in `app.ts` (`api.use(governanceRoutes)`). Base paths of section 8: `/meetings`, `/resolutions`,
 * `/action-items`, `/polls`, `/elections`, `/me/meetings`, `/me/action-items`, `/me/polls`, `/me/elections`, `/me/governance/home`. Each part
 * owns one router file. 22.1 and 22.2 share `/meetings/:id/*` but never the same method and path; literal sub-paths are declared before
 * `:param` siblings inside each router.
 */
export const governanceRoutes = Router();

governanceRoutes.use(governanceMeetingRoutes); // 22.1
governanceRoutes.use(governanceConductRoutes); // 22.2
governanceRoutes.use(governancePollRoutes); // 22.3
governanceRoutes.use(governanceElectionRoutes); // 22.4
governanceRoutes.use(governanceHomeRoutes); // 22.5
