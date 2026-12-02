// World totals' request handling: who a report comes from, and whether its body is usable.

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The client's address. Every region runs behind a reverse proxy on the same host, so a loopback
 * peer means the proxy: then the address it passes on (X-Real-IP, else the last X-Forwarded-For
 * entry, the one the proxy itself added) is the client's.
 */
export function clientIp(peer: string | undefined, headers: Headers): string {
  if (!peer || !LOOPBACK.has(peer)) return peer ?? "unknown";
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const fwd = headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
  return fwd?.length ? fwd[fwd.length - 1]! : peer;
}

/** One accepted report per key per `gapMs`; at most `maxKeys` remembered. */
export class ReportLimiter {
  private last = new Map<string, number>();
  constructor(
    private readonly gapMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** Whether a report from `key` may be accepted now (nothing is recorded). */
  allowed(key: string, now = Date.now()): boolean {
    return now - (this.last.get(key) ?? -Infinity) >= this.gapMs;
  }

  /** Records an accepted report. */
  record(key: string, now = Date.now()): void {
    this.last.delete(key);
    this.last.set(key, now);
    if (this.last.size <= this.maxKeys) return;
    for (const [k, t] of this.last) if (now - t >= this.gapMs) this.last.delete(k);
    // Still full of recent keys: drop the oldest (the map keeps insertion order)
    for (const k of this.last.keys()) {
      if (this.last.size <= this.maxKeys) break;
      this.last.delete(k);
    }
  }

  get size(): number {
    return this.last.size;
  }
}

/** A report body: a plain object whose counts are numbers. Other values are dropped; null when unusable. */
export function parseTally(text: string): Record<string, number> | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  return out;
}
