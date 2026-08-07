import { z } from "zod";

export const EntityIdSchema = z.uuid();
export const InstantSchema = z.iso.datetime();
