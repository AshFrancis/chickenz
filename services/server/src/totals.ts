// World totals' request handling: who a report comes from, and whether its body is usable.

/**
 * Whether a peer is the reverse proxy in front of us: loopback (nginx/Caddy on the host) or a
 * private address (Traefik on the Docker network). Each proxy replaces a client-sent X-Forwarded-For.
 */
function isProxy(peer: string): boolean {
  const ip = peer.startsWith("::ffff:") ? peer.slice(7) : peer;
  if (ip === "::1" || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(ip);
}

/**
 * The client's address. Behind the proxy, the client is the last X-Forwarded-For entry, the one the
 * proxy itself appended (earlier entries and X-Real-IP can come from the client), else X-Real-IP.
 */
export function clientIp(peer: string | undefined, headers: Headers): string {
  if (!peer || !isProxy(peer)) return peer ?? "unknown";
  const fwd = headers
    .get("x-forwarded-for")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (fwd?.length) return fwd[fwd.length - 1]!;
  return headers.get("x-real-ip")?.trim() || peer;
}

/** The key one client reports under: an IPv6 address by its /64, which one machine can hold whole. */
export function clientKey(ip: string): string {
  if (!ip.includes(":") || ip.startsWith("::ffff:")) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return (
    groups
      .slice(0, 4)
      .map((g) => (parseInt(g, 16) || 0).toString(16))
      .join(":") + "::/64"
  );
}

/** One accepted report per key per `gapMs`; at most `maxKeys` remembered. */
export class ReportLimiter {
  private last = new Map<string, number>();
  constructor(
    private readonly gapMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /**
   * Claims `key`'s slot if it's free: true when the report may go ahead. Claimed before the body is
   * read, so reports sent in parallel can't all pass; `release` hands back the slot of one refused.
   */
  take(key: string, now = Date.now()): boolean {
    if (now - (this.last.get(key) ?? -Infinity) < this.gapMs) return false;
    this.record(key, now);
    return true;
  }

  /** Hands back the slot claimed at `at`, unless a newer claim has replaced it. */
  release(key: string, at: number): void {
    if (this.last.get(key) === at) this.last.delete(key);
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

/** The body as text, or null once it passes `max` bytes (read no further, chunked or not). */
export async function readCapped(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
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
