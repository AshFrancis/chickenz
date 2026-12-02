// World totals' request handling: who a report comes from, and whether its body is usable.

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The client's address. Every region runs behind a reverse proxy on the same host, so a loopback
 * peer means the proxy: then the client is the last X-Forwarded-For entry, the one the proxy itself
 * appended (earlier entries and X-Real-IP can come from the client), else X-Real-IP.
 */
export function clientIp(peer: string | undefined, headers: Headers): string {
  if (!peer || !LOOPBACK.has(peer)) return peer ?? "unknown";
  const fwd = headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
  if (fwd?.length) return fwd[fwd.length - 1]!;
  return headers.get("x-real-ip")?.trim() || peer;
}

/**
 * One accepted report per key per `gapMs`, and at most `perMinute` across all keys (addresses can be
 * faked if the proxy passes a client's header through); at most `maxKeys` remembered.
 */
export class ReportLimiter {
  private last = new Map<string, number>();
  private recent: number[] = [];
  constructor(
    private readonly gapMs: number,
    private readonly perMinute = 60,
    private readonly maxKeys = 50_000,
  ) {}

  /**
   * Claims `key`'s slot if it's free: true when the report may go ahead. Claimed before the body is
   * read, so reports sent in parallel can't all pass; `release` hands back the slot of one refused.
   */
  take(key: string, now = Date.now()): boolean {
    if (now - (this.last.get(key) ?? -Infinity) < this.gapMs) return false;
    while (this.recent.length && now - this.recent[0]! >= 60_000) this.recent.shift();
    if (this.recent.length >= this.perMinute) return false;
    this.recent.push(now);
    this.record(key, now);
    return true;
  }

  /** Hands back the slot claimed at `at`, unless a newer claim has replaced it. */
  release(key: string, at: number): void {
    if (this.last.get(key) === at) this.last.delete(key);
    const i = this.recent.lastIndexOf(at);
    if (i >= 0) this.recent.splice(i, 1);
  }

  private record(key: string, now: number): void {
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
