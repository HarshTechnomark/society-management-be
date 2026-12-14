import { Router } from 'express';
import { communityConfigRoutes } from './community.config.routes';
import { communityFeedRoutes } from './community.feed.routes';
import { communityEventRoutes } from './community.events.routes';
import { communityBoardRoutes } from './community.boards.routes';

/**
 * Module 26 router, mounted ONCE in `app.ts` (`api.use(communityRoutes)`); every path starts with `/community/`. One router file per part
 * (README 7) so the parts never edit the same file: prep (config), A (feed and moderation), B (events), C (listings, groups, lost and
 * found, admin summary). The four never share a method and path.
 */
export const communityRoutes = Router();

communityRoutes.use(communityConfigRoutes); // prep: /community/config
communityRoutes.use(communityFeedRoutes); // part A
communityRoutes.use(communityEventRoutes); // part B
communityRoutes.use(communityBoardRoutes); // part C
