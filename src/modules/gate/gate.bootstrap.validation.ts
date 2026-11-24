import { z } from 'zod';

/** Part 17.2: query schemas of 8.12.1 `GET /gate/bootstrap` and 8.12.2 `GET /gate/summary` (strict). */
export const gateBootstrapSchemas = {
  bootstrap: z.object({ since: z.string().datetime({ offset: true }).optional() }).strict(),
  summary: z
    .object({ gateNodeId: z.union([z.literal('all'), z.coerce.number().int().positive()]).optional() })
    .strict(),
};
