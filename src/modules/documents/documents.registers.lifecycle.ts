import { setDecisionSeam } from './documents.lifecycle';
import { onShareDecision } from './documents.shares.service';

/** Part 23.3: sets the SHARE_CERTIFICATE_ACTION decision seam of `documents.lifecycle.ts` (idempotent; called by `registerDocuments()`). */
export function registerRegistersLifecycle(): void {
  setDecisionSeam('share', onShareDecision);
}
