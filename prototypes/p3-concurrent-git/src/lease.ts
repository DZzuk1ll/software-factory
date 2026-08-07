import { z } from "zod";

export const LeaseSchema = z
  .object({
    resourceId: z.string().min(1),
    holderId: z.string().min(1),
    fencingToken: z.number().int().positive(),
    expiresAt: z.string().datetime(),
  })
  .strict();

export type Lease = z.infer<typeof LeaseSchema>;

export class StaleLeaseError extends Error {
  constructor(resourceId: string) {
    super(`Lease for ${resourceId} is no longer current.`);
    this.name = "StaleLeaseError";
  }
}
