import { Router } from 'express';
import { documentsLibraryRoutes } from './documents.library.routes';
import { documentsCertificateRoutes } from './documents.certificates.routes';
import { documentsRegisterRoutes } from './documents.registers.routes';
import { documentsRulebookRoutes } from './documents.rulebook.routes';
import { documentsComplianceRoutes } from './documents.compliance.routes';

/**
 * Module 23 router, mounted ONCE in `app.ts` (`api.use(documentsRoutes)`). Base paths of section 8: `/document-folders`, `/documents`,
 * `/certificate-types`, `/certificate-requests`, `/public/certificates`, `/registers`, `/share-certificates`, `/rules`, `/rule-violations`,
 * `/compliance`, `/me/society-documents`, `/me/certificate-types`, `/me/certificate-requests`, `/me/membership`, `/me/rule-book`,
 * `/me/violations`. Each part owns one router file; literal sub-paths are declared before `:param` siblings inside each router.
 */
export const documentsRoutes = Router();

documentsRoutes.use(documentsLibraryRoutes); // 23.1
documentsRoutes.use(documentsCertificateRoutes); // 23.2
documentsRoutes.use(documentsRegisterRoutes); // 23.3
documentsRoutes.use(documentsRulebookRoutes); // 23.4
documentsRoutes.use(documentsComplianceRoutes); // 23.5
