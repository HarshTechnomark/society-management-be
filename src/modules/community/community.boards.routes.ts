import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { created, noContent, ok } from '../../utils/response';
import { ENT, PERM, type CommunityPermission } from './community.constants';
import { can, feature, featureWhen, h, idem, noSupport, society, v } from './community.http';
import { emptyBody, emptyQuery, idParam } from './community.validation';
import {
  claimBody,
  groupCreateBody,
  groupListQuery,
  groupPatchBody,
  interestBody,
  joinBody,
  listingCreateBody,
  listingListQuery,
  listingPatchBody,
  lostFoundCreateBody,
  lostFoundListQuery,
  lostFoundPatchBody,
  memberListQuery,
  memberParams,
  memberPatchBody,
  memberRejectBody,
  memberRemoveBody,
  versionBody,
  versionNoteBody,
} from './community.boards.validation';
import * as listings from './community.listings.service';
import * as groups from './community.groups.service';
import * as lf from './community.lostfound.service';
import { adminSummary } from './community.summary.service';
import './community.notify.templates'; // section 10: the 37 templates are registered when the app loads (module 16 registry)

/** PART C router (README 2 rows 50-82): listings 8.20, groups 8.21, lost and found 8.22, admin summary 8.23. */
export const communityBoardRoutes = Router();
const r = communityBoardRoutes;
const { view, create, postsView, postsEdit, postsDelete } = PERM;

// ------------------------------------------------------------------ listings (8.20)
r.get(
  '/community/listings',
  society(),
  can(view, postsView),
  feature(ENT.marketplace, 'read'),
  validate({ query: listingListQuery }),
  h(async (req, res) => ok(res, await listings.listListings(req.ctx, v(req).query))),
);
r.post(
  '/community/listings',
  society(),
  can(create),
  feature(ENT.marketplace),
  validate({ body: listingCreateBody }),
  featureWhen(ENT.contactRelay, req => v(req).body?.contactMode === 'CONTACT_REQUEST'),
  idem(),
  h(async (req, res) => created(res, await listings.createListing(req.ctx, v(req).body))),
);
r.get(
  '/community/listings/:id',
  society(),
  can(view, postsView),
  feature(ENT.marketplace, 'read'),
  validate({ params: idParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await listings.getListing(req.ctx, v(req).params.id))),
);
r.patch(
  '/community/listings/:id',
  society(),
  can(create),
  feature(ENT.marketplace),
  validate({ params: idParam, body: listingPatchBody }),
  featureWhen(ENT.contactRelay, req => v(req).body?.contactMode === 'CONTACT_REQUEST'),
  h(async (req, res) => ok(res, await listings.updateListing(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/community/listings/:id/mark-sold',
  society(),
  can(create),
  feature(ENT.marketplace),
  validate({ params: idParam, body: versionBody }),
  h(async (req, res) => ok(res, await listings.markSold(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/community/listings/:id/renew',
  society(),
  can(create),
  feature(ENT.marketplace),
  validate({ params: idParam, body: versionBody }),
  h(async (req, res) => ok(res, await listings.renewListing(req.ctx, v(req).params.id, v(req).body.version))),
);
r.delete(
  '/community/listings/:id',
  society(),
  can(create),
  feature(ENT.marketplace),
  validate({ params: idParam }),
  h(async (req, res) => {
    await listings.deleteListing(req.ctx, v(req).params.id);
    noContent(res);
  }),
);
r.post(
  '/community/listings/:id/interest',
  noSupport(),
  society(),
  can(create),
  feature(ENT.marketplace),
  feature(ENT.contactRelay),
  validate({ params: idParam, body: interestBody }),
  idem(),
  h(async (req, res) => ok(res, await listings.sendInterest(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ groups (8.21)
r.get(
  '/community/groups',
  society(),
  can(view, postsView),
  feature(ENT.groups, 'read'),
  validate({ query: groupListQuery }),
  h(async (req, res) => ok(res, await groups.listGroups(req.ctx, v(req).query))),
);
r.post(
  '/community/groups',
  society(),
  can(create, postsEdit),
  feature(ENT.groups),
  validate({ body: groupCreateBody }),
  idem(),
  h(async (req, res) => created(res, await groups.createGroup(req.ctx, v(req).body))),
);
r.get(
  '/community/groups/:id',
  society(),
  can(view, postsView),
  feature(ENT.groups, 'read'),
  validate({ params: idParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await groups.getGroup(req.ctx, v(req).params.id))),
);
r.patch(
  '/community/groups/:id',
  society(),
  can(create, postsEdit),
  feature(ENT.groups),
  validate({ params: idParam, body: groupPatchBody }),
  h(async (req, res) => ok(res, await groups.updateGroup(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/community/groups/:id/archive',
  society(),
  can(create, postsDelete),
  feature(ENT.groups),
  validate({ params: idParam, body: versionBody }),
  h(async (req, res) => ok(res, await groups.archiveGroup(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/community/groups/:id/restore',
  society(),
  can(postsDelete),
  feature(ENT.groups),
  validate({ params: idParam, body: versionBody }),
  h(async (req, res) => ok(res, await groups.restoreGroup(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/community/groups/:id/join',
  society(),
  can(create),
  feature(ENT.groups),
  validate({ params: idParam, body: joinBody }),
  h(async (req, res) => ok(res, await groups.joinGroup(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/community/groups/:id/leave',
  society(),
  can(view),
  feature(ENT.groups),
  validate({ params: idParam, body: emptyBody }),
  h(async (req, res) => ok(res, await groups.leaveGroup(req.ctx, v(req).params.id))),
);
r.get(
  '/community/groups/:id/members',
  society(),
  can(view, postsView),
  feature(ENT.groups, 'read'),
  validate({ params: idParam, query: memberListQuery }),
  h(async (req, res) => ok(res, await groups.listMembers(req.ctx, v(req).params.id, v(req).query))),
);
const memberAction = (action: 'approve' | 'reject' | 'remove', body: any) =>
  r.post(
    `/community/groups/:id/members/:memberId/${action}`,
    society(),
    can(create, postsEdit),
    feature(ENT.groups),
    validate({ params: memberParams, body }),
    h(async (req, res) =>
      ok(
        res,
        await groups.decideMember(req.ctx, v(req).params.id, v(req).params.memberId, action, v(req).body),
      ),
    ),
  );
memberAction('approve', versionBody);
memberAction('reject', memberRejectBody);
memberAction('remove', memberRemoveBody);
r.patch(
  '/community/groups/:id/members/:memberId',
  society(),
  can(view, postsEdit),
  feature(ENT.groups),
  validate({ params: memberParams, body: memberPatchBody }),
  h(async (req, res) =>
    ok(res, await groups.updateMember(req.ctx, v(req).params.id, v(req).params.memberId, v(req).body)),
  ),
);

// ------------------------------------------------------------------ lost and found (8.22)
r.get(
  '/community/lost-found',
  society(),
  can(view, postsView),
  feature(ENT.lostFound, 'read'),
  validate({ query: lostFoundListQuery }),
  h(async (req, res) => ok(res, await lf.listLostFound(req.ctx, v(req).query))),
);
r.post(
  '/community/lost-found',
  society(),
  can(create),
  feature(ENT.lostFound),
  validate({ body: lostFoundCreateBody }),
  idem(),
  h(async (req, res) => created(res, await lf.createLostFound(req.ctx, v(req).body))),
);
r.get(
  '/community/lost-found/:id',
  society(),
  can(view, postsView),
  feature(ENT.lostFound, 'read'),
  validate({ params: idParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await lf.getLostFound(req.ctx, v(req).params.id))),
);
r.patch(
  '/community/lost-found/:id',
  society(),
  can(create),
  feature(ENT.lostFound),
  validate({ params: idParam, body: lostFoundPatchBody }),
  h(async (req, res) => ok(res, await lf.updateLostFound(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/community/lost-found/:id/claim',
  society(),
  can(create),
  feature(ENT.lostFound),
  validate({ params: idParam, body: claimBody }),
  idem(),
  h(async (req, res) => ok(res, await lf.claimItem(req.ctx, v(req).params.id, v(req).body))),
);
const claimRoute = (
  path: string,
  action: 'accept' | 'reject' | 'withdraw' | 'returned' | 'close',
  perms: CommunityPermission[],
  body: any = versionBody,
) =>
  r.post(
    `/community/lost-found/:id/${path}`,
    society(),
    can(...perms),
    feature(ENT.lostFound),
    validate({ params: idParam, body }),
    h(async (req, res) => ok(res, await lf.claimAction(req.ctx, v(req).params.id, action, v(req).body))),
  );
claimRoute('claim/accept', 'accept', [create]);
claimRoute('claim/reject', 'reject', [create], versionNoteBody);
claimRoute('claim/withdraw', 'withdraw', [view]);
claimRoute('returned', 'returned', [create, postsEdit], versionNoteBody);
claimRoute('close', 'close', [create, postsEdit]);
r.delete(
  '/community/lost-found/:id',
  society(),
  can(create),
  feature(ENT.lostFound),
  validate({ params: idParam }),
  h(async (req, res) => {
    await lf.deleteLostFound(req.ctx, v(req).params.id);
    noContent(res);
  }),
);

// ------------------------------------------------------------------ admin summary (8.23)
r.get(
  '/community/admin/summary',
  society(),
  can(postsView),
  feature(ENT.feed, 'read'),
  validate({ query: emptyQuery }),
  h(async (req, res) => ok(res, await adminSummary(req.ctx))),
);
