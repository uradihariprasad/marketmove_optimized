import { describe, it, expect } from "vitest";
import { buildOptionChainSR } from "../src/lib/market/optionChainSR";
import type { OiIntelligence, OiWindow } from "../src/lib/market/oiIntelligence";

const NOW = Date.parse("2026-12-07T10:30:00+05:30");
function window(label: string, ms: number, ce: number, pe: number): OiWindow {
  return {
    label, windowMs: ms, status: "OK", reason: "test snapshot",
    baselineAt: NOW - ms, currentAt: NOW, actualSpanMs: ms,
    rows: [24900, 25000, 25100, 25200].map((strike) => ({
      strike, ceChange: ce, peChange: pe, ceChangePct: 1, peChangePct: 1,
      ceOi: 100_000, peOi: 100_000,
    })),
  };
}
function fixture(capturedAt = NOW): OiIntelligence {
  return {
    underlyingKey: "NSE_INDEX|Nifty 50", symbol: "NIFTY", expiry: "2026-12-10",
    spot: 25100, atmStrike: 25100, focusStrikes: [24900, 25000, 25100, 25200],
    strikeInterval: 100, ladder: [24900, 25000, 25100, 25200], capturedAt,
    windows: {
      w2: window("2m", 120000, 0, 12000),
      w5: window("5m", 300000, 0, 18000),
      w15: window("15m", 900000, 0, 25000),
      session: window("session", 900000, 0, 30000),
    },
    premiumChanges: [24900, 25000, 25100, 25200].map((strike) => ({
      strike, ce2m: -5, pe2m: -6, ce5m: -8, pe5m: -9, ce15m: -12, pe15m: -14,
    })),
    totalOi: [
      { strike: 24900, ceOi: 20_000, peOi: 120_000 },
      { strike: 25000, ceOi: 30_000, peOi: 100_000 },
      { strike: 25100, ceOi: 40_000, peOi: 40_000 },
      { strike: 25200, ceOi: 130_000, peOi: 20_000 },
    ],
    totals: { ceOi: 220_000, peOi: 280_000, pcrOi: 1.27 },
    concentration: { topCallStrikes: [], topPutStrikes: [] },
    postures: [],
    momentum: { state: "WAITING_FOR_PRICE_CONFIRMATION", reasons: [], agreement: "UNKNOWN", exhaustionEvidence: [] },
    zones: { primarySupport: null, primaryResistance: null, all: [] },
    history: { observations: 40, spanMs: 20 * 60_000, firstAt: NOW - 20 * 60_000, lastAt: NOW },
    dataQuality: { status: "LIVE", ageMs: 0, notes: [] },
  };
}

describe("option-chain-only S/R engine", () => {
  it("builds independent support/resistance levels and keeps OI-only provenance implicit", () => {
    const sr = buildOptionChainSR(fixture(), null, NOW);
    expect(sr.immediateSupport?.strike).toBe(25000);
    expect(sr.immediateResistance?.strike).toBe(25200);
    expect(sr.primarySupport?.side).toBe("SUPPORT");
    expect(sr.primaryResistance?.side).toBe("RESISTANCE");
    expect(sr.all.every((l) => l.score >= 0 && l.score <= 100)).toBe(true);
    expect(sr.all.find((l) => l.strike === 25000)?.writerSignal).toBe("LIKELY_WRITING");
  });

  it("retains the previous trend when the 15s UI poll sees the same provider snapshot", () => {
    const first = buildOptionChainSR(fixture(), null, NOW);
    const repeated = buildOptionChainSR(fixture(), first, NOW + 15_000);
    expect(repeated.all.find((l) => l.strike === 25000)?.trend)
      .toBe(first.all.find((l) => l.strike === 25000)?.trend);
    expect(repeated.computedAt).toBe(NOW + 15_000);
    expect(repeated.sourceCapturedAt).toBe(NOW);
  });

  it("uses a newer snapshot to update trend rather than flickering on UI refreshes", () => {
    const first = buildOptionChainSR(fixture(), null, NOW);
    const changed = fixture(NOW + 30_000);
    changed.windows.w2.rows.find((r) => r.strike === 25000)!.peChange = -50_000;
    changed.windows.w5.rows.find((r) => r.strike === 25000)!.peChange = -60_000;
    changed.windows.w15.rows.find((r) => r.strike === 25000)!.peChange = -70_000;
    changed.premiumChanges.find((r) => r.strike === 25000)!.pe2m = 8;
    changed.premiumChanges.find((r) => r.strike === 25000)!.pe5m = 8;
    changed.premiumChanges.find((r) => r.strike === 25000)!.pe15m = 8;
    const next = buildOptionChainSR(changed, first, NOW + 30_000);
    expect(next.sourceCapturedAt).toBe(NOW + 30_000);
    expect(next.all.find((l) => l.strike === 25000)?.trend).toBe("WEAKENING");
  });

  it("prioritizes 2m and 5m scalping signals over conflicting 15m context", () => {
    const data = fixture();
    const row = data.windows.w15.rows.find((r) => r.strike === 25000)!;
    row.peChange = -40_000; // 15m unwinding context
    const p15 = data.premiumChanges.find((r) => r.strike === 25000)!;
    p15.pe15m = 8;
    // Fresh 2m and 5m put-writing evidence should still lead the status.
    const sr = buildOptionChainSR(data, null, NOW);
    expect(sr.all.find((l) => l.strike === 25000)?.trend).toBe("STRENGTHENING");
    expect(sr.all.find((l) => l.strike === 25000)?.components.rapid2m).toBe(25);
    expect(sr.all.find((l) => l.strike === 25000)?.components.oi5m).toBe(25);
    expect(sr.all.find((l) => l.strike === 25000)?.components.sessionOi).toBe(5);
  });


  it("counts a valid neutral 2m/5m window as available but gives no directional defence points", () => {
    const data = fixture();
    data.windows.w2.rows.find((r) => r.strike === 25000)!.peChange = 0;
    data.windows.w5.rows.find((r) => r.strike === 25000)!.peChange = 0;
    const premium = data.premiumChanges.find((r) => r.strike === 25000)!;
    premium.pe2m = 0;
    premium.pe5m = 0;
    const sr = buildOptionChainSR(data, null, NOW);
    const level = sr.all.find((l) => l.strike === 25000)!;
    expect(level.components.rapid2m).toBe(0);
    expect(level.components.oi5m).toBe(0);
    expect(level.score).toBeLessThan(100);
  });


  it("does not award defensive support points to buying or unwinding", () => {
    const buying = fixture();
    buying.windows.w2.rows.find((r) => r.strike === 25000)!.peChange = 12_000;
    buying.premiumChanges.find((r) => r.strike === 25000)!.pe2m = 6;
    const buyingLevel = buildOptionChainSR(buying, null, NOW).all.find((l) => l.strike === 25000)!;
    expect(buyingLevel.writerSignal).toBe("POSSIBLE_BUYING");
    expect(buyingLevel.components.rapid2m).toBe(0);

    const unwinding = fixture();
    unwinding.windows.w2.rows.find((r) => r.strike === 25000)!.peChange = -12_000;
    unwinding.premiumChanges.find((r) => r.strike === 25000)!.pe2m = -6;
    const unwindLevel = buildOptionChainSR(unwinding, null, NOW).all.find((l) => l.strike === 25000)!;
    expect(unwindLevel.writerSignal).toBe("LIKELY_UNWINDING");
    expect(unwindLevel.components.rapid2m).toBe(0);
  });

  it("does not double-count premium and persistence diagnostics in the score", () => {
    const data = fixture();
    const first = buildOptionChainSR(data, null, NOW);
    const changed = fixture();
    changed.premiumChanges.forEach((r) => { r.pe2m = -50; r.pe5m = -50; r.pe15m = -50; });
    const second = buildOptionChainSR(changed, null, NOW);
    expect(second.all.find((l) => l.strike === 25000)!.score).toBe(first.all.find((l) => l.strike === 25000)!.score);
  });

  it("does not inflate a strike score when OI windows are missing", () => {
    const complete = fixture();
    const full = buildOptionChainSR(complete, null, NOW).all.find((l) => l.strike === 25000)!;
    const partial = fixture();
    partial.windows.w2.status = "COLLECTING";
    partial.windows.w2.rows = [];
    partial.windows.w5.status = "COLLECTING";
    partial.windows.w5.rows = [];
    partial.windows.w15.status = "COLLECTING";
    partial.windows.w15.rows = [];
    partial.premiumChanges.forEach((p) => { p.pe2m = null; p.pe5m = null; p.pe15m = null; });
    const reduced = buildOptionChainSR(partial, null, NOW).all.find((l) => l.strike === 25000)!;
    expect(reduced.score).toBeLessThan(full.score);
    expect(reduced.components.rapid2m).toBeNull();
    expect(reduced.components.oi5m).toBeNull();
  });

  it("does not contribute stale provider snapshots to option scoring components", () => {
    const data = fixture();
    data.dataQuality = { status: "STALE", ageMs: 60_000, notes: ["stale fixture"] };
    const level = buildOptionChainSR(data, null, NOW).all.find((x) => x.strike === 25000)!;
    expect(level.components.totalOi).toBeNull();
    expect(level.components.rapid2m).toBeNull();
    expect(level.components.oi5m).toBeNull();
    expect(level.components.oi15m).toBeNull();
    expect(level.components.sessionOi).toBeNull();
    expect(level.components.migration).toBeNull();
  });

  it("does not convert missing strike OI into a valid zero-point concentration", () => {
    const data = fixture();
    const row = data.totalOi.find((x) => x.strike === 25000)!;
    row.peOi = null;
    const level = buildOptionChainSR(data, null, NOW).all.find((x) => x.strike === 25000)!;
    expect(level.components.totalOi).toBeNull();
  });

  it("does not count session OI as available until a fast OI+premium window exists", () => {
    const data = fixture();
    data.windows.w2.status = "COLLECTING";
    data.windows.w2.rows = [];
    data.windows.w5.status = "COLLECTING";
    data.windows.w5.rows = [];
    data.premiumChanges.forEach((p) => { p.pe2m = null; p.pe5m = null; });
    const level = buildOptionChainSR(data, null, NOW).all.find((x) => x.strike === 25000)!;
    expect(level.components.sessionOi).toBeNull();
  });

  it("reports insufficient data rather than manufacturing a 2m signal", () => {
    const data = fixture();
    data.windows.w2.status = "COLLECTING";
    data.windows.w2.rows = [];
    data.premiumChanges.forEach((p) => { p.pe2m = null; p.ce2m = null; });
    const sr = buildOptionChainSR(data, null, NOW);
    expect(sr.all.find((l) => l.strike === 25000)?.components.rapid2m).toBeNull();
  });
});
