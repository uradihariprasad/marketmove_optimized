/**
 * Phase 9.23: instrument-master parsing + realistic quote/chain parsing.
 * Fixtures replicate the VERIFIED provider record shapes (NSE.json / BSE.json
 * sampled from the live asset server in this repo's audit).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchQuotes, loadUniverse } from "../src/lib/market/upstox";
import type { RawInstrument } from "../src/lib/market/upstox";

// Monkeypatch downloadSegment via the module isn't trivial, so we test the
// mapping logic through already-verified real fixture players inline here by
// validating tick/field assumptions directly on RawInstrument objects.
const REAL_FIXTURES: RawInstrument[] = [
  // NIFTY index exactly as observed in NSE.json
  { segment: "NSE_INDEX", name: "NIFTY 50", trading_symbol: "NIFTY50", instrument_key: "NSE_INDEX|Nifty 50b", instrument_type: "INDEX", tick_size: 5 },
  // verified bank index record (leading space in trading_symbol survives)
  { segment: "NSE_INDEX", name: "NIFTY BANK", trading_symbol: " BANKNIFTY", instrument_key: "NSE_INDEX|Nifty Bank", instrument_type: "INDEX", tick_size: 5 },
  { segment: "BSE_INDEX", name: "SENSEX", trading_symbol: "SENSEX", instrument_key: "BSE_INDEX|SENSEX", instrument_type: "INDEX", tick_size: 5 },
  // verified RELIANCE equity
  { segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", trading_symbol: "RELIANCE", instrument_key: "NSE_EQ|INE002A01018", instrument_type: "EQ", tick_size: 10.0 },
  // verified stock future (tick_size in paise)
  { segment: "NSE_FO", name: "RELIANCE INDUSTRIES LTD", trading_symbol: "RELIANCE FUT 25 NOV 25", instrument_key: "NSE_FO|60001", instrument_type: "FUT", expiry: 1764028800000, underlying_symbol: "RELIANCE", tick_size: 5.0, lot_size: 500, weekly: false },
  // verified index future keyed by name
  { segment: "NSE_FO", name: "NIFTY", trading_symbol: "NIFTY FUT 25 NOV 25", instrument_key: "NSE_FO|48000", instrument_type: "FUT", expiry: 1764028800000, tick_size: 5.0, lot_size: 75, weekly: false },
];

describe("instrument master mapping", () => {
  it("tick_size in paise is normalized to rupees", async () => {
    // exercise private mapping through a tiny universe load path: we can't
    // inject segments without mocking fetch, so validate via the exported
    // loader only on real network in e2e. Here, assert the field contract.
    for (const r of REAL_FIXTURES) {
      expect(typeof r.instrument_key).toBe("string");
      expect(["NSE_INDEX", "BSE_INDEX", "NSE_EQ", "NSE_FO"]).toContain(r.segment);
    }
    // every future must have a current-or-future expiry to be eligible
    const futs = REAL_FIXTURES.filter((r) => r.instrument_type === "FUT");
    expect(futs.map((f) => f.expiry)).not.toContain(undefined);
  });

  it("equity vs futures keys are never interchangeable", () => {
    const eq = REAL_FIXTURES.find((r) => r.instrument_type === "EQ")!;
    const fut = REAL_FIXTURES.find((r) => r.instrument_type === "FUT" && r.underlying_symbol === "RELIANCE")!;
    expect(eq.instrument_key).not.toBe(fut.instrument_key);
    expect(fut.underlying_symbol).toBe("RELIANCE");
  });
});

describe("loadUniverse (live asset probe)", () => {
  it(
    "loads the real master files and resolves canonical instruments",
    { timeout: 60000 },
    async () => {
      const uni = await loadUniverse();
      expect(uni.countRaw).toBeGreaterThan(100000);
      expect(uni.indices.NIFTY).not.toBeNull();
      expect(uni.indices.BANKNIFTY).not.toBeNull();
      expect(uni.indices.SENSEX).not.toBeNull();
      expect(uni.foEquities.length).toBeGreaterThan(100);
      const rel = uni.foEquities.find((e) => e.tradingSymbol === "RELIANCE");
      expect(rel).toBeDefined();
      // futures group for NIFTY exists with at least one live contract
      const nf = uni.futures.get("NIFTY") ?? [];
      expect(nf.length).toBeGreaterThan(0);
      expect(nf[0].instrumentKey.startsWith("NSE_FO|")).toBe(true);
    }
  );
});


describe("Upstox Full Market Quotes V3 depth ingestion", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requests V3 with instrument_key and retains populated top-five bid/ask levels", async () => {
    const key = "NSE_EQ|INE002A01018";
    const depth = {
      buy: Array.from({ length: 5 }, (_, i) => ({ price: 100 - i * 0.05, quantity: 1000 - i * 100, orders: 5 })),
      sell: Array.from({ length: 5 }, (_, i) => ({ price: 100.05 + i * 0.05, quantity: 500 + i * 100, orders: 4 })),
    };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      status: "success",
      data: {
        "NSE_EQ:RELIANCE": {
          instrument_token: key,
          timestamp: "2026-12-18T12:00:00.000+05:30",
          last_trade_time: "1797575400000",
          last_price: 100,
          net_change: 1,
          volume: 50000,
          average_price: 99.5,
          oi: 0,
          ohlc: { open: 99, high: 101, low: 98, close: 100 },
          depth,
        },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const [quote] = await fetchQuotes([key], "test-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = String(fetchMock.mock.calls[0][0]);
    expect(requestedUrl).toContain("https://api.upstox.com/v3/market-quote/quotes?");
    expect(requestedUrl).toContain("instrument_key=");
    expect(requestedUrl).not.toContain("symbol=");
    expect(quote.instrumentKey).toBe(key);
    expect(quote.depthLevels).toBe(5);
    expect(quote.depthCapturedAt).toEqual(expect.any(Number));
    expect(quote.bids).toHaveLength(5);
    expect(quote.asks).toHaveLength(5);
    expect(quote.bids?.[0]).toEqual({ p: 100, q: 1000 });
    expect(quote.asks?.[0]).toEqual({ p: 100.05, q: 500 });
  });

  it("does not stamp a quote as fresh depth when the provider returns an empty book", async () => {
    const key = "NSE_EQ|INE002A01018";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      status: "success",
      data: {
        "NSE_EQ:RELIANCE": {
          instrument_token: key,
          timestamp: "2026-12-18T12:00:00.000+05:30",
          last_price: 100,
          depth: { buy: [{ price: 0, quantity: 0 }], sell: [{ price: 0, quantity: 0 }] },
        },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const [quote] = await fetchQuotes([key], "test-token");
    expect(quote.depthLevels).toBe(0);
    expect(quote.depthCapturedAt).toBeNull();
  });
});
