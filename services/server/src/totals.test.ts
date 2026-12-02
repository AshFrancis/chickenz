import { describe, expect, test } from "bun:test";
import { clientIp, clientKey, parseTally, readCapped, ReportLimiter } from "./totals";

const h = (o: Record<string, string>) => new Headers(o);

describe("clientIp", () => {
  test("a direct peer is the client", () => {
    expect(clientIp("203.0.113.5", h({ "x-real-ip": "1.2.3.4" }))).toBe("203.0.113.5");
  });
  test("behind the local proxy, the last X-Forwarded-For entry (the proxy's) wins over a client's X-Real-IP", () => {
    expect(clientIp("::1", h({ "x-forwarded-for": "6.6.6.6, 198.51.100.8", "x-real-ip": "7.7.7.7" }))).toBe(
      "198.51.100.8",
    );
  });
  test("with no X-Forwarded-For, X-Real-IP", () => {
    expect(clientIp("127.0.0.1", h({ "x-real-ip": "198.51.100.7" }))).toBe("198.51.100.7");
  });
  test("a proxy on a private Docker network (Traefik) counts as the proxy", () => {
    for (const peer of ["172.18.0.2", "10.0.0.5", "192.168.1.4", "::ffff:172.20.0.3", "fd00::2"])
      expect(clientIp(peer, h({ "x-forwarded-for": "198.51.100.9" }))).toBe("198.51.100.9");
  });
  test("a public peer is never treated as the proxy", () => {
    for (const peer of ["172.32.0.1", "8.8.8.8", "2001:db8::1"])
      expect(clientIp(peer, h({ "x-forwarded-for": "1.1.1.1" }))).toBe(peer);
  });
  test("a loopback peer with no headers stays itself", () => {
    expect(clientIp("127.0.0.1", h({}))).toBe("127.0.0.1");
  });
});

describe("ReportLimiter", () => {
  test("one report per key per gap; other keys unaffected", () => {
    const l = new ReportLimiter(20_000);
    expect(l.take("a", 0)).toBe(true);
    expect(l.take("a", 19_999)).toBe(false);
    expect(l.take("b", 5_000)).toBe(true);
    expect(l.take("a", 20_000)).toBe(true);
  });
  test("parallel reports: only the first claim passes, before any body is read", () => {
    const l = new ReportLimiter(20_000);
    const claims = Array.from({ length: 20 }, () => l.take("a", 0));
    expect(claims.filter(Boolean).length).toBe(1);
  });
  test("a refused body hands its slot back", () => {
    const l = new ReportLimiter(20_000);
    expect(l.take("a", 0)).toBe(true);
    l.release("a", 0);
    expect(l.take("a", 1)).toBe(true);
  });
  test("a late refusal doesn't free a newer claim's slot", () => {
    const l = new ReportLimiter(20_000);
    expect(l.take("a", 0)).toBe(true);
    expect(l.take("a", 20_000)).toBe(true);
    l.release("a", 0);
    expect(l.take("a", 20_100)).toBe(false);
  });
  test("never remembers more than maxKeys, even when all are recent", () => {
    const l = new ReportLimiter(20_000, 3);
    for (let i = 0; i < 10; i++) l.take(`k${i}`, 1000 + i);
    expect(l.size).toBe(3);
    expect(l.take("k9", 1010)).toBe(false);
    expect(l.take("k0", 1010)).toBe(true);
  });
});

describe("parseTally", () => {
  test("keeps numeric counts, drops other values", () => {
    expect(parseTally('{"kos":3,"matches":true,"damage":"250","taunts":[2]}')).toEqual({ kos: 3 });
  });
  test("rejects what isn't a JSON object", () => {
    for (const t of ["", "x", "null", "[1,2]", '"s"', "5"]) expect(parseTally(t)).toBeNull();
  });
});

describe("clientKey", () => {
  test("IPv4 (and IPv4-mapped) addresses are their own key", () => {
    expect(clientKey("198.51.100.7")).toBe("198.51.100.7");
    expect(clientKey("::ffff:198.51.100.7")).toBe("::ffff:198.51.100.7");
  });
  test("every address in one IPv6 /64 shares a key", () => {
    const k = clientKey("2001:db8:1:2::1");
    expect(clientKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(k);
    expect(clientKey("2001:0db8:0001:0002:0:0:0:9")).toBe(k);
    expect(clientKey("2001:db8:1:3::1")).not.toBe(k);
  });
  test("compressed forms that cut into the /64 expand correctly", () => {
    expect(clientKey("2001:db8::1")).toBe(clientKey("2001:db8:0:0:5::"));
  });
});

describe("readCapped", () => {
  const chunked = (bytes: number) =>
    new Request("http://x/", {
      method: "POST",
      body: new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes; i += 1024) c.enqueue(new Uint8Array(Math.min(1024, bytes - i)).fill(97));
          c.close();
        },
      }),
    });
  test("a small body is read whole", async () => {
    expect(await readCapped(new Request("http://x/", { method: "POST", body: '{"kos":1}' }), 4096)).toBe('{"kos":1}');
  });
  test("a large chunked body (no Content-Length) stops at the cap", async () => {
    expect(await readCapped(chunked(5_000_000), 4096)).toBeNull();
  });
  test("a declared length over the cap isn't read", async () => {
    const r = new Request("http://x/", { method: "POST", body: "x", headers: { "content-length": "99999" } });
    expect(await readCapped(r, 4096)).toBeNull();
  });
});
