export interface RequestRateLimiterOptions {
    pruneIntervalMs?: number;
    maxKeys?: number;
}

const DEFAULT_PRUNE_INTERVAL_MS: number = 60_000;

/** In-memory sliding-window limiter: at most `limit` units per key within `windowMs`. */
export class RequestRateLimiter {
    private readonly hits: Map<string, number[]> = new Map<string, number[]>();
    private readonly pruneIntervalMs: number;
    private readonly maxKeys: number;
    private lastPrunedAt: number | null = null;

    public constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        private readonly now: () => number = Date.now,
        options: RequestRateLimiterOptions = {},
    ) {
        const pruneIntervalMs: number = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
        if (!Number.isFinite(pruneIntervalMs) || pruneIntervalMs < 0) {
            throw new RangeError('RequestRateLimiter pruneIntervalMs must be a finite number of at least 0.');
        }
        const maxKeys: number = options.maxKeys ?? Number.POSITIVE_INFINITY;
        if (maxKeys !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
            throw new RangeError('RequestRateLimiter maxKeys must be an integer of at least 1.');
        }
        this.pruneIntervalMs = pruneIntervalMs;
        this.maxKeys = maxKeys;
    }

    public consume(key: string, cost: number = 1): boolean {
        const units: number = Number.isInteger(cost) && cost > 0 ? cost : 1;

        return this.take(key, units, this.now());
    }

    public allows(key: string): boolean {
        return this.recentHits(key, this.now()).length < this.limit;
    }

    public reserve(key: string): number | null {
        const now: number = this.now();

        return this.take(key, 1, now) ? now : null;
    }

    public release(key: string, timestamp: number): void {
        const timestamps: number[] | undefined = this.hits.get(key);
        if (timestamps === undefined) {
            return;
        }
        const index: number = timestamps.indexOf(timestamp);
        if (index >= 0) {
            timestamps.splice(index, 1);
        }
        if (timestamps.length === 0) {
            this.hits.delete(key);
        }
    }

    public reset(key: string): void {
        this.hits.delete(key);
    }

    public retryAfterMs(key: string): number {
        if (this.limit <= 0) {
            return Number.POSITIVE_INFINITY;
        }
        const now: number = this.now();
        const recent: number[] = this.recentHits(key, now);
        if (recent.length < this.limit) {
            return 0;
        }

        return Math.max(0, recent[recent.length - this.limit] + this.windowMs - now);
    }

    /** Drops keys with no hit inside the window; `consume` and `reserve` already call it once per `pruneIntervalMs`. */
    public prune(now: number = this.now()): void {
        for (const [key, timestamps] of this.hits) {
            if (timestamps.every((timestamp: number): boolean => now - timestamp >= this.windowMs)) {
                this.hits.delete(key);
            }
        }
    }

    private take(key: string, units: number, now: number): boolean {
        this.pruneWhenDue(now);
        const recent: number[] = this.recentHits(key, now);
        const allowed: boolean = recent.length + units <= this.limit;
        if (allowed) {
            for (let unit: number = 0; unit < units; unit++) {
                recent.push(now);
            }
            this.store(key, recent);
        } else if (this.hits.has(key)) {
            this.hits.set(key, recent);
        }

        return allowed;
    }

    private recentHits(key: string, now: number): number[] {
        return (this.hits.get(key) ?? []).filter((timestamp: number): boolean => now - timestamp < this.windowMs);
    }

    private store(key: string, recent: number[]): void {
        const isNewKey: boolean = !this.hits.has(key);
        this.hits.set(key, recent);
        if (isNewKey) {
            this.evictOverCapacity();
        }
    }

    private pruneWhenDue(now: number): void {
        if (this.lastPrunedAt === null || now < this.lastPrunedAt) {
            this.lastPrunedAt = now;
            return;
        }
        if (now - this.lastPrunedAt < this.pruneIntervalMs) {
            return;
        }
        this.lastPrunedAt = now;
        this.prune(now);
    }

    private evictOverCapacity(): void {
        for (const key of this.hits.keys()) {
            if (this.hits.size <= this.maxKeys) {
                return;
            }
            this.hits.delete(key);
        }
    }
}
