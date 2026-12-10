import crypto from 'node:crypto';
import type { Logger } from 'pino';
import {
  AuditEventSchema,
  type AuditActorType,
  type AuditEvent,
  type AuditEventType,
  type OperationState,
} from '@byjoyce/shared';
import type { BlingAuditEntry, BlingAuditLogger } from '../bling/types.js';
import type { AuditEventsRepository } from '../storage/repositories.js';
import { sanitizeRecord } from './logger.js';

export interface RecordAuditParams {
  correlationId: string;
  operationId?: string | null;
  draftId?: string | null;
  eventType: AuditEventType;
  actorType: AuditActorType;
  actorId: string;
  previousState?: OperationState | null;
  nextState?: OperationState | null;
  summary: string;
  metadata?: Record<string, unknown>;
}

export class AuditService {
  constructor(
    private readonly repo: AuditEventsRepository,
    private readonly logger: Logger,
  ) {}

  public record(params: RecordAuditParams): AuditEvent {
    const sanitizedMetadata = sanitizeRecord(params.metadata);
    const event = AuditEventSchema.parse({
      id: crypto.randomUUID(),
      correlationId: params.correlationId,
      operationId: params.operationId ?? null,
      draftId: params.draftId ?? null,
      eventType: params.eventType,
      actorType: params.actorType,
      actorId: params.actorId,
      previousState: params.previousState ?? null,
      nextState: params.nextState ?? null,
      summary: params.summary,
      metadata: sanitizedMetadata,
      createdAt: new Date().toISOString(),
    });

    this.repo.append(event);

    this.logger.info(
      {
        auditEventId: event.id,
        eventType: event.eventType,
        correlationId: event.correlationId,
        operationId: event.operationId,
        draftId: event.draftId,
        actorType: event.actorType,
        actorId: event.actorId,
        previousState: event.previousState,
        nextState: event.nextState,
        metadata: sanitizedMetadata,
      },
      event.summary,
    );

    return event;
  }

  public listByOperation(operationId: string): AuditEvent[] {
    return this.repo.listByOperation(operationId);
  }

  public listByCorrelation(correlationId: string): AuditEvent[] {
    return this.repo.listByCorrelation(correlationId);
  }

  public listRecent(limit = 100): AuditEvent[] {
    return this.repo.listRecent(limit);
  }

  /**
   * Adapter implementing `BlingAuditLogger` from `apps/backend/src/bling/types.ts`
   * so all Bling OAuth/HTTP/Product/Stock calls emit sanitized append-only audit events.
   */
  public asBlingAuditLogger(): BlingAuditLogger {
    return {
      log: (entry: BlingAuditEntry) => {
        this.record({
          correlationId: entry.correlationId,
          operationId: entry.operationId ?? null,
          draftId: entry.draftId ?? null,
          eventType: entry.eventType,
          actorType: 'bling',
          actorId: 'bling-api-v3',
          summary: entry.summary,
          metadata: entry.metadata,
        });
      },
    };
  }
}
