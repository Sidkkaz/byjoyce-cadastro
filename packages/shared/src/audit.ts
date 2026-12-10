import { z } from 'zod';
import { OperationStateSchema } from './state-machine.js';

export const AUDIT_ACTOR_TYPES = [
  'system',
  'n8n',
  'whatsapp',
  'operator',
  'bling',
] as const;

export const AuditActorTypeSchema = z.enum(AUDIT_ACTOR_TYPES);
export type AuditActorType = z.infer<typeof AuditActorTypeSchema>;

export const AUDIT_EVENT_TYPES = [
  'INGEST_RECEIVED',
  'INGEST_DUPLICATE_IGNORED',
  'INGEST_REJECTED_AUTH',
  'INGEST_REJECTED_SENDER',
  'PARSE_STARTED',
  'PARSE_COMPLETED',
  'PARSE_FAILED',
  'SKU_SCAN_STARTED',
  'SKU_RESERVED',
  'SKU_RECALCULATED',
  'SKU_RESERVATION_RELEASED',
  'DRAFT_CREATED',
  'DRAFT_EDITED',
  'DRAFT_APPROVED',
  'DRAFT_CANCELLED',
  'DRAFT_EXPIRED',
  'BLING_OAUTH_CONNECTED',
  'BLING_OAUTH_REFRESHED',
  'BLING_OAUTH_FAILED',
  'BLING_OAUTH_DISCONNECTED',
  'COMMIT_STARTED',
  'BLING_PRODUCT_CREATE_REQUESTED',
  'BLING_PRODUCT_CREATED',
  'BLING_PRODUCT_CREATE_FAILED',
  'BLING_STOCK_SYNC_STARTED',
  'BLING_STOCK_POSTED',
  'BLING_STOCK_POST_FAILED',
  'BLING_STOCK_VERIFIED',
  'BLING_STOCK_MISMATCH',
  'OPERATION_COMPLETED',
  'OPERATION_PARTIAL_SUCCESS',
  'OPERATION_FAILED',
  'OPERATION_NEEDS_MANUAL_INTERVENTION',
  'OPERATION_RETRIED',
  'OPERATION_RECONCILED',
  'STATE_TRANSITION',
] as const;

export const AuditEventTypeSchema = z.enum(AUDIT_EVENT_TYPES);
export type AuditEventType = z.infer<typeof AuditEventTypeSchema>;

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  correlationId: z.string().min(1),
  operationId: z.string().nullable(),
  draftId: z.string().nullable(),
  eventType: AuditEventTypeSchema,
  actorType: AuditActorTypeSchema,
  actorId: z.string().min(1),
  previousState: OperationStateSchema.nullable(),
  nextState: OperationStateSchema.nullable(),
  summary: z.string().min(1),
  /**
   * Sanitized structured payload. Must NEVER contain secrets, tokens, or raw cookies.
   */
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;
