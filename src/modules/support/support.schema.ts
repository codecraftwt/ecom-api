import { z } from 'zod';
import {
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../models/SupportTicket.js';
import { objectId } from '../../utils/schemas.js';

const messageBody = z
  .string()
  .trim()
  .min(2, 'Write a little more so we can help')
  .max(4000, 'Keep it under 4000 characters');

export const createTicketSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(4, 'Give your request a short title')
    .max(140, 'Keep the title under 140 characters'),
  category: z.enum(TICKET_CATEGORIES).default('other'),
  orderId: objectId.optional(),
  message: messageBody,
});

export const customerReplySchema = z.object({ body: messageBody });

export const staffReplySchema = z.object({
  body: messageBody,
  /** A note for colleagues only. */
  internal: z.boolean().default(false),
  /** Moves the request on in the same step, e.g. reply and resolve. */
  status: z.enum(TICKET_STATUSES).optional(),
});

export const updateTicketSchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    /** null takes the request off whoever has it. */
    assignedTo: objectId.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
