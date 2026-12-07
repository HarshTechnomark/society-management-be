import { Router } from 'express';
import { vendorsVendorRoutes } from './vendors.vendors.routes';
import { vendorsPoRoutes } from './vendors.po.routes';
import { vendorsBillRoutes } from './vendors.bills.routes';
import { vendorsAssetRoutes } from './vendors.assets.routes';
import { vendorsMeterRoutes } from './vendors.meters.routes';

/**
 * Module 21 router, mounted ONCE in `app.ts` (`api.use(vendorsRoutes)`). Base paths of section 8: `/vendors`, `/vendor-contracts`, `/purchase-orders`,
 * `/vendor-bills`, `/assets`, `/maintenance-schedules`, `/work-orders`, `/utility-meters`, `/utility-readings`, `/me/utility-readings`. Each part
 * owns one prefixed router file; routers do not share base paths, so the order below is free, and every literal sub-path (`/vendor-bills/tds-preview`,
 * `/assets/qr-tags`, `/assets/scan/:qrToken`, `/utility-readings/approve`, `/utility-readings/import`) is declared before its `/:id` sibling INSIDE
 * its router. The work app routes (`/work/*`, 8.11) belong to module 28, which calls `vendors.public.ts`.
 */
export const vendorsRoutes = Router();

vendorsRoutes.use(vendorsVendorRoutes); // 21.1 /vendors*, /vendor-contracts*
vendorsRoutes.use(vendorsPoRoutes); // 21.2 /purchase-orders*
vendorsRoutes.use(vendorsBillRoutes); // 21.3 /vendor-bills*
vendorsRoutes.use(vendorsAssetRoutes); // 21.4 /assets*, /maintenance-schedules*, /work-orders*
vendorsRoutes.use(vendorsMeterRoutes); // 21.5 /utility-meters*, /utility-readings*, /me/utility-readings
