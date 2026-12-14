import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { created, noContent, ok } from '../../utils/response';
import { ENT, PERM } from './community.constants';
import { can, feature, h, idem, noSupport, society, v } from './community.http';
import { emptyBody, emptyQuery, idParam } from './community.validation';
import * as s from './community.feed.validation';
import * as posts from './community.posts.service';
import * as comments from './community.comments.service';
import * as reactions from './community.reactions.service';
import * as reports from './community.reports.service';
import * as mod from './community.moderation.service';
import * as sanctions from './community.sanctions.service';

/**
 * PART A router (README 7): posts, comments, reactions, reports, blocks, moderation lists and actions, sanctions (8.3-8.12).
 * The literal `/community/moderation/...` routes come BEFORE `/community/moderation/:targetType/:id/<action>`.
 */
export const communityFeedRoutes = Router();
const r = communityFeedRoutes;
const { view: RV, create: RC, postsView: PV, postsEdit: PE, postsDelete: PD, postsApprove: PA } = PERM;

// ------------------------------------------------------------------ posts (8.3-8.5)
r.get(
  '/community/posts',
  society(),
  can(RV, PV),
  feature(ENT.feed, 'read'),
  validate({ query: s.feedQuery }),
  h(async (req, res) => ok(res, await posts.listPosts(req.ctx, v(req).query))),
);
r.post(
  '/community/posts',
  society(),
  can(RC),
  feature(ENT.feed),
  validate({ body: s.postCreate }),
  idem(),
  h(async (req, res) => created(res, await posts.createPost(req.ctx, v(req).body))),
);
r.get(
  '/community/posts/:id',
  society(),
  can(RV, PV),
  feature(ENT.feed, 'read'),
  validate({ params: idParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await posts.getPost(req.ctx, v(req).params.id))),
);
r.patch(
  '/community/posts/:id',
  society(),
  can(RC),
  feature(ENT.feed),
  validate({ params: idParam, body: s.postPatch }),
  h(async (req, res) =>
    ok(res, await posts.updatePost(req.ctx, v(req).params.id, v(req).body), 'Post updated'),
  ),
);
r.delete(
  '/community/posts/:id',
  society(),
  can(RC),
  feature(ENT.feed),
  validate({ params: idParam }),
  h(async (req, res) => {
    await posts.deletePost(req.ctx, v(req).params.id);
    return noContent(res);
  }),
);

// ------------------------------------------------------------------ comments (8.6)
r.get(
  '/community/posts/:id/comments',
  society(),
  can(RV, PV),
  feature(ENT.feed, 'read'),
  validate({ params: idParam, query: s.commentsQuery }),
  h(async (req, res) => ok(res, await comments.listComments(req.ctx, v(req).params.id, v(req).query))),
);
r.post(
  '/community/posts/:id/comments',
  society(),
  can(RC),
  feature(ENT.feed),
  validate({ params: idParam, body: s.commentCreate }),
  idem(),
  h(async (req, res) => created(res, await comments.createComment(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/community/comments/:id',
  society(),
  can(RC),
  feature(ENT.feed),
  validate({ params: idParam }),
  h(async (req, res) => {
    await comments.deleteComment(req.ctx, v(req).params.id);
    return noContent(res);
  }),
);

// ------------------------------------------------------------------ reactions (8.7)
for (const [path, type] of [
  ['/community/posts/:id/reaction', 'post'],
  ['/community/comments/:id/reaction', 'comment'],
] as const) {
  r.put(
    path,
    society(),
    can(RC),
    feature(ENT.feed),
    validate({ params: idParam, body: s.reactionBody }),
    h(async (req, res) =>
      ok(res, await reactions.setReaction(req.ctx, type, v(req).params.id, v(req).body.reaction)),
    ),
  );
  r.delete(
    path,
    society(),
    can(RC),
    feature(ENT.feed),
    validate({ params: idParam }),
    h(async (req, res) => ok(res, await reactions.removeReaction(req.ctx, type, v(req).params.id))),
  );
}

// ------------------------------------------------------------------ reports and blocks (8.8, 8.9)
r.post(
  '/community/reports',
  society(),
  can(RV),
  feature(ENT.moderation),
  validate({ body: s.reportCreate }),
  idem(),
  h(async (req, res) => created(res, await reports.createReport(req.ctx, v(req).body), 'Reported')),
);
r.get(
  '/community/blocks',
  society(),
  can(RV),
  feature(ENT.moderation, 'read'),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await reports.listBlocks(req.ctx))),
);
r.put(
  '/community/blocks/:userId',
  society(),
  can(RV),
  feature(ENT.moderation),
  validate({ params: s.userIdParam, body: emptyBody }),
  h(async (req, res) => ok(res, await reports.blockUser(req.ctx, v(req).params.userId), 'Blocked')),
);
r.delete(
  '/community/blocks/:userId',
  society(),
  can(RV),
  feature(ENT.moderation),
  validate({ params: s.userIdParam }),
  h(async (req, res) => ok(res, await reports.unblockUser(req.ctx, v(req).params.userId), 'Unblocked')),
);

// ------------------------------------------------------------------ moderation lists (8.10)
r.get(
  '/community/moderation/reports',
  noSupport(),
  society(),
  can(PV),
  feature(ENT.moderation, 'read'),
  validate({ query: s.modReportsQuery }),
  h(async (req, res) => ok(res, await mod.listReportQueue(req.ctx, v(req).query))),
);
r.get(
  '/community/moderation/pending',
  society(),
  can(PV),
  feature(ENT.moderation, 'read'),
  validate({ query: s.modPendingQuery }),
  h(async (req, res) => ok(res, await mod.listPendingQueue(req.ctx, v(req).query))),
);

// ------------------------------------------------------------------ post flags and dismiss (8.11; literal paths first)
for (const [action, ent] of [
  ['pin', ENT.feed],
  ['unpin', ENT.feed],
  ['lock-comments', ENT.moderation],
  ['unlock-comments', ENT.moderation],
] as const) {
  r.post(
    `/community/moderation/posts/:id/${action}`,
    society(),
    can(PE),
    feature(ent),
    validate({ params: idParam, body: s.postFlagBody }),
    h(async (req, res) => ok(res, await mod.postFlag(req.ctx, v(req).params.id, action, v(req).body))),
  );
}
r.post(
  '/community/moderation/reports/dismiss',
  society(),
  can(PE),
  feature(ENT.moderation),
  validate({ body: s.dismissBody }),
  h(async (req, res) => ok(res, await mod.dismissReports(req.ctx, v(req).body), 'Reports dismissed')),
);

// ------------------------------------------------------------------ sanctions and user history (8.12)
r.get(
  '/community/moderation/sanctions',
  society(),
  can(PV),
  feature(ENT.moderation, 'read'),
  validate({ query: s.sanctionsQuery }),
  h(async (req, res) => ok(res, await sanctions.listSanctions(req.ctx, v(req).query))),
);
r.post(
  '/community/moderation/sanctions',
  society(),
  can(PE, PA),
  feature(ENT.moderation),
  validate({ body: s.sanctionCreate }),
  idem(),
  h(async (req, res) => created(res, await sanctions.issueSanction(req.ctx, v(req).body), 'Sanction issued')),
);
r.post(
  '/community/moderation/sanctions/:id/lift',
  society(),
  can(PE, PA),
  feature(ENT.moderation),
  validate({ params: idParam, body: s.liftBody }),
  h(async (req, res) =>
    ok(res, await sanctions.liftSanction(req.ctx, v(req).params.id, v(req).body), 'Sanction lifted'),
  ),
);
r.get(
  '/community/moderation/users/:userId',
  society(),
  can(PV),
  feature(ENT.moderation, 'read'),
  validate({ params: s.userIdParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await sanctions.userHistory(req.ctx, v(req).params.userId))),
);

// ------------------------------------------------------------------ moderation actions (8.11, BR-26-23); a bad targetType is 404
const ACTION_PERM = { hide: PE, restore: PE, remove: PD, approve: PA, reject: PA } as const;
for (const action of s.MOD_ACTIONS) {
  r.post(
    `/community/moderation/:targetType/:id/${action}`,
    society(),
    can(ACTION_PERM[action]),
    feature(ENT.moderation),
    validate({ params: s.modTargetParams, body: s.modActionBody }),
    h(async (req, res) =>
      ok(res, await mod.moderate(req.ctx, v(req).params.targetType, v(req).params.id, action, v(req).body)),
    ),
  );
}
