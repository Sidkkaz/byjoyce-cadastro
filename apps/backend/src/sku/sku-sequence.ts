import type { BlingProductListItem, DomainConfig } from '@byjoyce/shared';
import type { AuditService } from '../audit/audit-service.js';
import type {
  BlingCatalogScanResult,
  BlingRequestContext,
} from '../bling/types.js';
import { normalizeAsciiUpper } from '../config/domain-config.js';
import type { OperationalStore } from '../storage/redis.js';
import type { SkuReservationsRepository } from '../storage/repositories.js';

export interface SkuCatalogProvider {
  listAllCatalogSkus(ctx?: BlingRequestContext): Promise<BlingCatalogScanResult>;
  findBySkus(skus: string[], ctx?: BlingRequestContext): Promise<BlingProductListItem[]>;
}

export type SkuPatternMode = 'auto' | 'dashed' | 'attached' | 'numeric';

export interface NextSkuComputationOptions {
  prefix?: string;
  minDigits?: number;
  mode?: SkuPatternMode;
  occupiedSkus?: Iterable<string>;
  minLastNumber?: number;
}

export interface NextSkuComputationResult {
  sku: string;
  prefix: string;
  sequenceNumber: number;
  width: number;
  pattern: 'dashed' | 'attached' | 'numeric';
}

/**
 * Computes the next sequential SKU from an unordered set of existing SKUs (Bling catalog + active reservations).
 * NEVER trusts ordering or last item — scans every SKU, extracts the true numeric maximum,
 * preserves prefix and zero-padding width, and guarantees uniqueness against all occupied SKUs.
 *
 * Supported patterns:
 * - Dashed prefix (Byjoyce & standard): `CLR-145` -> `CLR-146`, `PROD-001` -> `PROD-002`
 * - Attached alphanumeric prefix: `CAM0001` -> `CAM0002`
 * - Pure numeric: `1001` -> `1002`, `0041` -> `0042`
 */
export function computeNextSequentialSku(
  existingSkus: Iterable<string>,
  options: NextSkuComputationOptions = {},
): NextSkuComputationResult {
  const occupiedUpper = new Set<string>();
  const allSkus: string[] = [];

  for (const raw of existingSkus) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    allSkus.push(trimmed);
    occupiedUpper.add(trimmed.toUpperCase());
  }
  if (options.occupiedSkus) {
    for (const raw of options.occupiedSkus) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      allSkus.push(trimmed);
      occupiedUpper.add(trimmed.toUpperCase());
    }
  }

  const normalizedPrefix = options.prefix ? normalizeAsciiUpper(options.prefix) : '';
  const minDigits = options.minDigits ?? 3;
  let mode: 'dashed' | 'attached' | 'numeric' =
    options.mode && options.mode !== 'auto' ? options.mode : 'dashed';

  // Auto-detect pattern if mode === 'auto'
  if (!options.mode || options.mode === 'auto') {
    if (!normalizedPrefix) {
      // Pure numeric if no prefix given and numeric SKUs exist
      const hasPureNumeric = allSkus.some((s) => /^\d+$/.test(s));
      mode = hasPureNumeric ? 'numeric' : 'dashed';
    } else {
      // Check whether existing SKUs for this prefix use dashed ("PROD-001") or attached ("CAM0001")
      const escaped = escapeRegex(normalizedPrefix);
      const dashedRegex = new RegExp(`^${escaped}-(\\d+)(?:\\s|$)`, 'i');
      const attachedRegex = new RegExp(`^${escaped}(\\d+)(?:\\s|$)`, 'i');
      const hasDashed = allSkus.some((s) => dashedRegex.test(s));
      const hasAttached = allSkus.some((s) => attachedRegex.test(s));
      if (!hasDashed && hasAttached) {
        mode = 'attached';
      } else {
        mode = 'dashed';
      }
    }
  }

  let maxNum = 0;
  let observedWidth = 0;

  if (mode === 'numeric') {
    for (const sku of allSkus) {
      const m = sku.match(/^(\d+)(?:\s|$)/);
      if (!m?.[1]) continue;
      const num = Number.parseInt(m[1], 10);
      if (Number.isFinite(num) && num >= maxNum) {
        maxNum = num;
      }
      if (m[1].length > observedWidth) {
        observedWidth = m[1].length;
      }
    }
    const width = Math.max(observedWidth, options.minDigits ?? 1);
    let next = maxNum + 1;
    let candidate = formatNumeric(next, width);
    while (occupiedUpper.has(candidate.toUpperCase())) {
      next += 1;
      candidate = formatNumeric(next, width);
    }
    return {
      sku: candidate,
      prefix: '',
      sequenceNumber: next,
      width,
      pattern: 'numeric',
    };
  }

  const effectivePrefix = normalizedPrefix || 'PRD';
  const escaped = escapeRegex(effectivePrefix);
  const matcher =
    mode === 'attached'
      ? new RegExp(`^${escaped}(\\d+)(?:\\s|$)`, 'i')
      : new RegExp(`^${escaped}-(\\d+)(?:\\s|$)`, 'i');

  for (const sku of allSkus) {
    const m = sku.match(matcher);
    if (!m?.[1]) continue;
    const digitsStr = m[1];
    const num = Number.parseInt(digitsStr, 10);
    if (Number.isFinite(num) && num > maxNum) {
      maxNum = num;
    }
    if (digitsStr.length > observedWidth) {
      observedWidth = digitsStr.length;
    }
  }

  const width = observedWidth > 0 ? observedWidth : minDigits;
  if (options.minLastNumber !== undefined && options.minLastNumber > maxNum) {
    maxNum = options.minLastNumber;
  }
  let next = maxNum + 1;
  const format = (n: number) =>
    mode === 'attached'
      ? `${effectivePrefix}${String(n).padStart(width, '0')}`
      : `${effectivePrefix}-${String(n).padStart(width, '0')}`;

  let candidate = format(next);
  while (occupiedUpper.has(candidate.toUpperCase())) {
    next += 1;
    candidate = format(next);
  }

  return {
    sku: candidate,
    prefix: effectivePrefix,
    sequenceNumber: next,
    width,
    pattern: mode,
  };
}

function formatNumeric(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

export function buildVariationSkuSuffix(params: {
  attributes?: Record<string, string>;
  attributeValue: string;
}): string {
  const entries = Object.entries(params.attributes ?? {});
  const raw =
    entries.length > 0
      ? entries.map(([, v]) => v).join(' ')
      : params.attributeValue;

  const cleaned = normalizeAsciiUpper(raw)
    .replace(/[^A-Z0-9\s\-_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return (cleaned || 'VAR').slice(0, 32);
}

export interface AllocateDraftSkusInput {
  draftId: string;
  operationId: string;
  correlationId: string;
  prefix: string;
  minDigits?: number;
  mode?: SkuPatternMode;
  explicitParentSku?: string | null;
  forceCatalogRescan?: boolean;
  variations: Array<{
    attributeValue: string;
    attributes?: Record<string, string>;
    skuSuffix?: string;
  }>;
}

export interface AllocatedDraftSkusResult {
  parentSku: string;
  prefix: string;
  sequenceNumber: number | null;
  variationSkus: Array<{ sku: string; skuSuffix: string }>;
  catalogScanned: boolean;
  catalogSkuCount: number;
}

export interface PrePublishCollisionCheckResult {
  hasCollision: boolean;
  collidingSkus: string[];
  existingBlingEntries: BlingProductListItem[];
}

const CATALOG_CACHE_KEY = 'bling:catalog:skus';

export class SkuSequenceService {
  constructor(
    private readonly catalogProvider: SkuCatalogProvider,
    private readonly reservationsRepo: SkuReservationsRepository,
    private readonly operationalStore: OperationalStore,
    private readonly auditService: AuditService,
    private readonly domainConfig: DomainConfig,
    private readonly options: {
      catalogCacheTtlSeconds: number;
      reservationTtlHours?: number;
    },
  ) {}

  /**
   * Allocates and atomically reserves unique parent + variation SKUs under a distributed lock.
   * Checks BOTH full Bling catalog (all pages, parents + variations) AND SQLite active/committed reservations.
   */
  public async allocateForDraft(
    input: AllocateDraftSkusInput,
  ): Promise<AllocatedDraftSkusResult> {
    const normalizedPrefix = normalizeAsciiUpper(
      input.prefix || this.domainConfig.fallbackSkuPrefix,
    );
    const lockKey = `lock:sku:prefix:${normalizedPrefix || 'NUMERIC'}`;

    return this.operationalStore.withLock(
      lockKey,
      15_000,
      async () => {
        // 1. Fetch complete Bling catalog SKUs (all pages, parents + variations)
        const { skus: catalogSkus, scanned: catalogScanned } = await this.loadCatalogSkus({
          correlationId: input.correlationId,
          operationId: input.operationId,
          draftId: input.draftId,
          forceRescan: Boolean(input.forceCatalogRescan),
        });

        // 2. Load all occupied SQLite reservations (COMMITTED + unexpired RESERVED by other drafts)
        const occupiedReservations = this.reservationsRepo.getOccupiedSkus(input.draftId);
        const occupiedReservationSkus = occupiedReservations.map((r) => r.sku);

        const occupiedSetUpper = new Set<string>();
        for (const s of catalogSkus) occupiedSetUpper.add(s.trim().toUpperCase());
        for (const s of occupiedReservationSkus) occupiedSetUpper.add(s.trim().toUpperCase());

        // 3. Determine Parent SKU
        let parentSku: string;
        let sequenceNumber: number | null = null;
        let resolvedPrefix = normalizedPrefix;

        if (input.explicitParentSku && input.explicitParentSku.trim()) {
          const explicit = input.explicitParentSku.trim().toUpperCase();
          if (occupiedSetUpper.has(explicit)) {
            throw new Error(
              `SKU explícito "${explicit}" já está em uso no catálogo Bling ou reservado por outro rascunho.`,
            );
          }
          parentSku = explicit;
          const seqMatch = explicit.match(/(\d+)$/);
          sequenceNumber = seqMatch?.[1] ? Number.parseInt(seqMatch[1], 10) : null;
        } else {
          const rule = this.domainConfig.prefixRules.find(
            (r) => r.prefix === normalizedPrefix,
          );
          const computed = computeNextSequentialSku(catalogSkus, {
            prefix: input.mode === 'numeric' ? '' : normalizedPrefix,
            minDigits: input.minDigits ?? this.domainConfig.skuMinDigits,
            mode: input.mode ?? 'auto',
            occupiedSkus: occupiedReservationSkus,
            minLastNumber: rule?.minLastNumber,
          });
          parentSku = computed.sku;
          sequenceNumber = computed.sequenceNumber;
          resolvedPrefix = computed.prefix || normalizedPrefix;
        }

        occupiedSetUpper.add(parentSku.toUpperCase());

        // 4. Generate unique variation SKUs (`<PARENT_SKU><separator><SUFFIX>`)
        const separator = this.domainConfig.skuSeparator ?? ' ';
        const variationSkus: Array<{ sku: string; skuSuffix: string }> = [];

        for (const v of input.variations) {
          const baseSuffix = v.skuSuffix
            ? normalizeAsciiUpper(v.skuSuffix)
            : buildVariationSkuSuffix({
                attributes: v.attributes,
                attributeValue: v.attributeValue,
              });

          let suffix = baseSuffix;
          let candidate = `${parentSku}${separator}${suffix}`.trim();
          let counter = 2;

          while (occupiedSetUpper.has(candidate.toUpperCase())) {
            suffix = `${baseSuffix}-${counter}`;
            candidate = `${parentSku}${separator}${suffix}`.trim();
            counter += 1;
          }

          occupiedSetUpper.add(candidate.toUpperCase());
          variationSkus.push({ sku: candidate, skuSuffix: suffix });
        }

        // 5. Release any previous RESERVED (non-COMMITTED) SKUs belonging to this same draft
        const released = this.reservationsRepo.releaseReservedForDraft(input.draftId);
        for (const oldSku of released) {
          await this.operationalStore.del(`sku:reserved:${oldSku.toUpperCase()}`);
        }

        // 6. Atomically persist new reservations in SQLite + mirror TTL keys in Redis
        const ttlHours = this.options.reservationTtlHours ?? this.domainConfig.draftExpirationHours;
        const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();

        const reservationEntries = [
          { sku: parentSku, prefix: resolvedPrefix, sequenceNumber },
          ...variationSkus.map((v) => ({
            sku: v.sku,
            prefix: resolvedPrefix,
            sequenceNumber: null,
          })),
        ];

        this.reservationsRepo.reserveSkusAtomic({
          draftId: input.draftId,
          operationId: input.operationId,
          entries: reservationEntries,
          expiresAt,
        });

        const ttlSeconds = ttlHours * 3600;
        for (const entry of reservationEntries) {
          await this.operationalStore.set(
            `sku:reserved:${entry.sku.toUpperCase()}`,
            input.draftId,
            ttlSeconds,
          );
        }

        this.auditService.record({
          correlationId: input.correlationId,
          operationId: input.operationId,
          draftId: input.draftId,
          eventType: 'SKU_RESERVED',
          actorType: 'system',
          actorId: 'sku-sequence-service',
          summary: `SKU pai ${parentSku} e ${variationSkus.length} variação(ões) reservados`,
          metadata: {
            parentSku,
            prefix: resolvedPrefix,
            sequenceNumber,
            variationSkus: variationSkus.map((v) => v.sku),
            catalogScanned,
            catalogSkuCount: catalogSkus.length,
          },
        });

        return {
          parentSku,
          prefix: resolvedPrefix,
          sequenceNumber,
          variationSkus,
          catalogScanned,
          catalogSkuCount: catalogSkus.length,
        };
      },
      { waitTimeoutMs: 10_000, retryDelayMs: 25 },
    );
  }

  /**
   * Reserves operator-edited SKUs for a draft (called when an operator explicitly overrides a SKU via PATCH).
   * Rejects if any SKU is committed or reserved by another draft.
   */
  public async reserveExplicitSkusForDraft(params: {
    draftId: string;
    operationId: string;
    prefix: string;
    skus: string[];
  }): Promise<void> {
    const normalizedPrefix = normalizeAsciiUpper(params.prefix || this.domainConfig.fallbackSkuPrefix);
    await this.operationalStore.withLock(`lock:sku:prefix:${normalizedPrefix}`, 10_000, async () => {
      const released = this.reservationsRepo.releaseReservedForDraft(params.draftId);
      for (const oldSku of released) {
        await this.operationalStore.del(`sku:reserved:${oldSku.toUpperCase()}`);
      }

      const ttlHours = this.options.reservationTtlHours ?? this.domainConfig.draftExpirationHours;
      const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();

      this.reservationsRepo.reserveSkusAtomic({
        draftId: params.draftId,
        operationId: params.operationId,
        entries: params.skus.map((sku) => ({
          sku: sku.trim(),
          prefix: normalizedPrefix,
          sequenceNumber: null,
        })),
        expiresAt,
      });

      for (const sku of params.skus) {
        await this.operationalStore.set(
          `sku:reserved:${sku.trim().toUpperCase()}`,
          params.draftId,
          ttlHours * 3600,
        );
      }
    });
  }

  /**
   * Releases ONLY temporary RESERVED SKUs on draft cancellation.
   * Already COMMITTED SKUs are NEVER released or made reusable.
   */
  public async releaseForDraft(params: {
    draftId: string;
    operationId: string;
    correlationId: string;
    actorId: string;
  }): Promise<string[]> {
    const releasedSkus = this.reservationsRepo.releaseReservedForDraft(params.draftId);
    for (const sku of releasedSkus) {
      await this.operationalStore.del(`sku:reserved:${sku.toUpperCase()}`);
    }

    if (releasedSkus.length > 0) {
      this.auditService.record({
        correlationId: params.correlationId,
        operationId: params.operationId,
        draftId: params.draftId,
        eventType: 'SKU_RESERVATION_RELEASED',
        actorType: 'operator',
        actorId: params.actorId,
        summary: `Liberadas ${releasedSkus.length} reserva(s) temporária(s) de SKU`,
        metadata: { releasedSkus },
      });
    }

    return releasedSkus;
  }

  /**
   * Marks all SKUs of a draft as permanently COMMITTED and invalidates the catalog cache.
   */
  public async markCommittedAndInvalidateCache(draftId: string): Promise<void> {
    this.reservationsRepo.markCommittedForDraft(draftId);
    const records = this.reservationsRepo.getByDraftId(draftId);
    for (const rec of records) {
      await this.operationalStore.del(`sku:reserved:${rec.sku.toUpperCase()}`);
    }
    await this.invalidateCatalogCache();
  }

  public async invalidateCatalogCache(): Promise<void> {
    await this.operationalStore.del(CATALOG_CACHE_KEY);
  }

  /**
   * Pre-publish safety check: directly queries Bling API (`findBySkus`) bypassing cache
   * to verify that no manual product was created in Bling with any of the draft's SKUs
   * after the draft was created.
   */
  public async checkCollisionsBeforePublish(params: {
    skus: string[];
    correlationId: string;
    operationId: string;
    draftId: string;
  }): Promise<PrePublishCollisionCheckResult> {
    const cleanSkus = Array.from(
      new Set(params.skus.map((s) => s.trim()).filter(Boolean)),
    );
    if (cleanSkus.length === 0) {
      return { hasCollision: false, collidingSkus: [], existingBlingEntries: [] };
    }

    const found = await this.catalogProvider.findBySkus(cleanSkus, {
      correlationId: params.correlationId,
      operationId: params.operationId,
      draftId: params.draftId,
    });

    const wantedUpper = new Set(cleanSkus.map((s) => s.toUpperCase()));
    const collidingEntries = found.filter((entry) =>
      wantedUpper.has((entry.codigo ?? '').trim().toUpperCase()),
    );
    const collidingSkus = Array.from(
      new Set(collidingEntries.map((e) => (e.codigo ?? '').trim()).filter(Boolean)),
    );

    return {
      hasCollision: collidingSkus.length > 0,
      collidingSkus,
      existingBlingEntries: collidingEntries,
    };
  }

  private async loadCatalogSkus(params: {
    correlationId: string;
    operationId: string;
    draftId: string;
    forceRescan: boolean;
  }): Promise<{ skus: string[]; scanned: boolean }> {
    if (!params.forceRescan) {
      const cached = await this.operationalStore.getJson<{ skus: string[]; scannedAt: string }>(
        CATALOG_CACHE_KEY,
      );
      if (cached) {
        return { skus: cached.skus, scanned: false };
      }
    }

    this.auditService.record({
      correlationId: params.correlationId,
      operationId: params.operationId,
      draftId: params.draftId,
      eventType: 'SKU_SCAN_STARTED',
      actorType: 'system',
      actorId: 'sku-sequence-service',
      summary: 'Iniciando varredura completa de SKUs no catálogo Bling',
      metadata: { forceRescan: params.forceRescan },
    });

    try {
      const scan = await this.catalogProvider.listAllCatalogSkus({
        correlationId: params.correlationId,
        operationId: params.operationId,
        draftId: params.draftId,
      });

      await this.operationalStore.setJson(
        CATALOG_CACHE_KEY,
        { skus: scan.skus, scannedAt: scan.scannedAt },
        this.options.catalogCacheTtlSeconds,
      );

      return { skus: scan.skus, scanned: true };
    } catch {
      // If Bling OAuth is disconnected during initial draft ingestion, gracefully fall back to
      // local SQLite reservations so the draft can still be queued for review; pre-publish check
      // will still require live Bling verification before any commit.
      return { skus: [], scanned: false };
    }
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
