export interface MetricsSnapshot {
  messagesReceived: number;
  messagesRejected: number;
  draftsCreated: number;
  approvals: number;
  completed: number;
  partialSuccess: number;
  blingErrors: number;
  authErrors: number;
  stockDivergences: number;
  processingDurationMs: {
    count: number;
    totalMs: number;
    avgMs: number;
    p95Ms: number;
    lastMs: number;
  };
}

export class MetricsCollector {
  private counters = {
    messagesReceived: 0,
    messagesRejected: 0,
    draftsCreated: 0,
    approvals: 0,
    completed: 0,
    partialSuccess: 0,
    blingErrors: 0,
    authErrors: 0,
    stockDivergences: 0,
  };

  private readonly durations: number[] = [];
  private totalDurationMs = 0;
  private lastDurationMs = 0;
  private static readonly MAX_SAMPLES = 500;

  public inc(metric: keyof typeof this.counters, by = 1): void {
    this.counters[metric] += by;
  }

  public observeDuration(durationMs: number): void {
    const clamped = Math.max(0, Math.round(durationMs * 100) / 100);
    this.lastDurationMs = clamped;
    this.totalDurationMs += clamped;
    this.durations.push(clamped);
    if (this.durations.length > MetricsCollector.MAX_SAMPLES) {
      this.durations.shift();
    }
  }

  public snapshot(): MetricsSnapshot {
    const count = this.durations.length;
    const sorted = [...this.durations].sort((a, b) => a - b);
    const p95Index = count > 0 ? Math.min(count - 1, Math.floor(count * 0.95)) : 0;
    const p95Ms = count > 0 ? (sorted[p95Index] ?? 0) : 0;
    const avgMs = count > 0 ? Math.round((this.totalDurationMs / count) * 100) / 100 : 0;

    return {
      ...this.counters,
      processingDurationMs: {
        count,
        totalMs: Math.round(this.totalDurationMs * 100) / 100,
        avgMs,
        p95Ms,
        lastMs: this.lastDurationMs,
      },
    };
  }
}
