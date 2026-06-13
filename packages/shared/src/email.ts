import { z } from "zod";

export const inboundEmailSchema = z.object({
  from: z.string().email(),
  to: z.string().email(),
  subject: z.string().default(""),
  bodyText: z.string().default(""),
  messageId: z.string().min(1),
  inReplyTo: z.string().min(1).optional(),
  references: z.array(z.string().min(1)).optional(),
});

export type InboundEmail = z.infer<typeof inboundEmailSchema>;
