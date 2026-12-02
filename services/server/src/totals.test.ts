import { describe, expect, test } from "bun:test";
import { clientIp, parseTally, ReportLimiter } from "./totals";

const h = (o: Record<string, string>) => new Headers(o);

describe("clientIp", () => {
  test("a direct peer is the client", () => {
    expect(clientIp("203.0.113.5", h({ "x-real-ip": "1.2.3.4" }))).toBe("203.0.113.5");
  });
  test("behind the local proxy, X-Real-IP is the client", () => {
    expect(clientIp("127.0.0.1", h({ "x-real-ip": "198.51.100.7" }))).toBe("198.51.100.7");
  });
  test("else the last X-Forwarded-For entry, which the proxy added", () => {
    expect(clientIp("::1", h({ "x-forwarded-for": "6.6.6.6, 198.51.100.8" }))).toBe("198.51.100.8");
  });
  test("a loopback peer with no headers stays itself", () => {
    expect(clientIp("127.0.0.1", h({}))).toBe("127.0.0.1");
  });
});

describe("ReportLimiter", () => {
  test("one report per key per gap; other keys unaffected", () => {
    const l = new ReportLimiter(20_000);
    expect(l.allowed("a", 0)).toBe(true);
    l.record("a", 0);
    expect(l.allowed("a", 19_999)).toBe(false);
    expect(l.allowed("b", 5_000)).toBe(true);
    expect(l.allowed("a", 20_000)).toBe(true);
  });
  test("checking alone records nothing (a rejected body doesn't use the slot)", () => {
    const l = new ReportLimiter(20_000);
    l.allowed("a", 0);
    expect(l.allowed("a", 1)).toBe(true);
  });
  test("never remembers more than maxKeys, even when all are recent", () => {
    const l = new ReportLimiter(20_000, 3);
    for (let i = 0; i < 10; i++) l.record(`k${i}`, 1000 + i);
    expect(l.size).toBe(3);
    expect(l.allowed("k9", 1010)).toBe(false);
    expect(l.allowed("k0", 1010)).toBe(true);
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
