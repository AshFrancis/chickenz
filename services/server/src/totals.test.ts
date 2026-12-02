import { describe, expect, test } from "bun:test";
import { clientIp, parseTally, ReportLimiter } from "./totals";

const h = (o: Record<string, string>) => new Headers(o);

describe("clientIp", () => {
  test("a direct peer is the client", () => {
    expect(clientIp("203.0.113.5", h({ "x-real-ip": "1.2.3.4" }))).toBe("203.0.113.5");
  });
  test("behind the local proxy, the last X-Forwarded-For entry (the proxy's) wins over a client's X-Real-IP", () => {
    expect(clientIp("::1", h({ "x-forwarded-for": "6.6.6.6, 198.51.100.8", "x-real-ip": "7.7.7.7" }))).toBe("198.51.100.8");
  });
  test("with no X-Forwarded-For, X-Real-IP", () => {
    expect(clientIp("127.0.0.1", h({ "x-real-ip": "198.51.100.7" }))).toBe("198.51.100.7");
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
  test("at most perMinute reports across all clients, then room again a minute on", () => {
    const l = new ReportLimiter(20_000, 3);
    const got = ["a", "b", "c", "d"].map((k, i) => l.take(k, i));
    expect(got).toEqual([true, true, true, false]);
    expect(l.take("d", 60_000)).toBe(true);
  });
  test("never remembers more than maxKeys, even when all are recent", () => {
    const l = new ReportLimiter(20_000, 1000, 3);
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
