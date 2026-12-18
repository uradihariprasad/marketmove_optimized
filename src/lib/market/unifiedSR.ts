/**
 * Unified Support & Resistance decision layer.
 *
 * ROOT CAUSE THIS FIXES: `srEngine.buildZones()` (price-structure zones) and
 * `oiIntelligence.buildOiZones()` (OI-derived candidates) were computed by
 * two engines that never met. The chart consumed only structural zones; the
 * OI tab consumed only OI zones; nothing produced an IMMEDIATE vs PRIMARY
 * distinction. This module is the single decision layer both consume.
 *
 * It does NOT recompute structure or OI. It merges the existing outputs and
 * selects four levels with two DIFFERENT rules:
 *   - IMMEDIATE = proximity (nearest valid level on the correct side)
 *   - PRIMARY   = strength  (highest confluence on the correct side)
 * so the two can legitimately be different levels.
 *
 * Invariants:
 *  - OI-only candidates remain unconfirmed until the structural engine observes qualifying price action.
 *  - A support is always below spot; a resistance always above.
 *  - When no reliable level exists, an explicit unavailable state is returned.
 */

import { Zone, round4 } from "./types";
import type { OiWindow, TotalOiRow, OiZone, StrikePosture } from "./oiIntelligence";
import type { OptionChainSrLevel, OptionChainSrTrend } from "./optionChainSR";

// ------------------------------------------------------------------- types

export type SrRole = "IMMEDIATE_SUPPORT" | "PRIMARY_SUPPORT" | "IMMEDIATE_RESISTANCE" | "PRIMARY_RESISTANCE";

export type SupportState =
  | "STRONG_SUPPORT" | "SUPPORT_STRENGTHENING" | "WEAK_SUPPORT"
  | "SUPPORT_WEAKENING" | "SUPPORT_BREAKDOWN_RISK";
export type ResistanceState =
  | "STRONG_RESISTANCE" | "RESISTANCE_STRENGTHENING" | "WEAK_RESISTANCE"
  | "RESISTANCE_WEAKENING" | "RESISTANCE_BREAKOUT_RISK";
export type SrState = SupportState | ResistanceState;

export interface SrEvidence {
  k: string;
  detail: string;
  weight: number;
  maxWeight?: number;
  source: "STRUCTURE" | "PROFILE" | "VWAP" | "OI_2M" | "OI_5M" | "OI_15M" | "OI_SESSION" | "OI_TOTAL" | "PREMIUM" | "REACTION" | "DEPTH";
}

export interface UnifiedLevel {
  id: string;
  role: SrRole;
  side: "SUPPORT" | "RESISTANCE";
  /** Representative price plus the zone band it came from. */
  price: number;
  lower: number;
  upper: number;
  distancePct: number;
  state: SrState;
  /** 0..100 transparent confluence score. NOT a probability. */
  score: number;
  strengthLabel: "STRONG" | "MODERATE" | "WEAK" | "VERY_WEAK" | "LOW_COVERAGE" | "UNCONFIRMED";
  coverage: number;
  scoreBreakdown: { key: string; label: string; configuredWeight: number; weight: number; score: number | null; contribution: number; detail: string }[];
  /** Price confirmation is granted only by qualifying price action, never OI alone. */
  provenance: "STRUCTURAL" | "OI_CANDIDATE" | "CONFLUENCE";
  priceConfirmed: boolean;
  confirmation: "CONFIRMED" | "CANDIDATE";
  evidence: SrEvidence[];
  contributingStrikes: number[];
  invalidation: string;
  updatedAt: number;
}

export interface UnifiedSR {
  instrumentKey: string;
  spot: number | null;
  immediateSupport: UnifiedLevel | null;
  primarySupport: UnifiedLevel | null;
  immediateResistance: UnifiedLevel | null;
  primaryResistance: UnifiedLevel | null;
  /** Every merged candidate, for chart overlays and the summary panel. */
  all: UnifiedLevel[];
  unavailable: { support: string | null; resistance: string | null };
  notes: string[];
  updatedAt: number;
}

export interface UnifiedSrInput {
  instrumentKey: string;
  spot: number | null;
  /** Existing price-structure zones from srEngine.buildZones(). */
  structural: Zone[];
  /** Existing OI candidates from oiIntelligence.buildOiZones(). */
  oiZones: OiZone[];
  /** OI windows for strengthening / weakening evaluation. */
  w2?: OiWindow | null;
  w5?: OiWindow | null;
  w15?: OiWindow | null;
  session?: OiWindow | null;
  totalOi?: TotalOiRow[];
  postures?: StrikePosture[];
  optionLevels?: OptionChainSrLevel[];
  depth?: { bids?: { p: number; q: number }[]; asks?: { p: number; q: number }[]; levels: 0 | 1 | 5; quality: string; capturedAt: number } | null;
  atr?: number | null;
  /** Previously emitted levels — enables hysteresis against flickering. */
  previous?: UnifiedSR | null;
  now?: number;
}

// ------------------------------------------------------------- scoring

/** Hysteresis: a new level must beat the incumbent by this margin to replace it. */
const REPLACE_MARGIN = 8;
/** Zones closer than this fraction of ATR are treated as the same level. */
const CLUSTER_ATR_FRACTION = 0.5;

function changeAt(w: OiWindow | null | undefined, strike: number, side: "CE" | "PE"): number | null {
  if (!w || w.status !== "OK") return null;
  const r = w.rows.find((x) => x.strike === strike);
  return side === "CE" ? r?.ceChange ?? null : r?.peChange ?? null;
}

/**
 * Evaluate OI behaviour around a level and translate it into a lifecycle
 * state plus evidence. Rising Call OI is NEVER automatically resistance and
 * rising Put OI is NEVER automatically support: premium direction and the
 * underlying's reaction are required to separate writing from buying.
 */
function evaluateOiBehaviour(
  side: "SUPPORT" | "RESISTANCE",
  strikes: number[],
  inp: UnifiedSrInput
): { evidence: SrEvidence[]; strengthening: number; weakening: number } {
  const evidence: SrEvidence[] = [];
  const optSide: "CE" | "PE" = side === "RESISTANCE" ? "CE" : "PE";
  let strengthening = 0;
  let weakening = 0;

  const sum = (w: OiWindow | null | undefined) =>
    strikes.reduce<number | null>((acc, s) => {
      const v = changeAt(w, s, optSide);
      if (v === null) return acc;
      return (acc ?? 0) + v;
    }, null);

  const c2 = sum(inp.w2);
  const c5 = sum(inp.w5);
  const c15 = sum(inp.w15);
  const cS = sum(inp.session);

  evidence.push({
    k: `2m ${optSide} OI`,
    detail: c2 === null ? (inp.w2?.reason ?? "unavailable") : `${c2 > 0 ? "+" : ""}${Math.round(c2)} contracts (${c2 > 0 ? "addition" : c2 < 0 ? "reduction" : "unchanged"}; premium posture is scored in the option-chain component)`,
    weight: 0, maxWeight: 0, source: "OI_2M",
  });

  // 5-minute window = short-term change
  if (c5 !== null) {
    evidence.push({
      k: `5m ${optSide} OI`,
      detail: `${c5 > 0 ? "+" : ""}${Math.round(c5)} contracts (${c5 > 0 ? "addition" : c5 < 0 ? "reduction" : "unchanged"}; positioning requires premium confirmation)`,
      weight: 0, maxWeight: 0,
      source: "OI_5M",
    });
  } else {
    evidence.push({ k: "5m OI", detail: inp.w5?.reason ?? "unavailable", weight: 0, maxWeight: 0, source: "OI_5M" });
  }

  // 15-minute window = broader context
  if (c15 !== null) {
    evidence.push({
      k: `15m ${optSide} OI`,
      detail: `${c15 > 0 ? "+" : ""}${Math.round(c15)} contracts (${c15 > 0 ? "addition" : c15 < 0 ? "reduction" : "unchanged"}; positioning requires premium confirmation)`,
      weight: 0, maxWeight: 0,
      source: "OI_15M",
    });
  } else {
    evidence.push({ k: "15m OI", detail: inp.w15?.reason ?? "unavailable", weight: 0, maxWeight: 0, source: "OI_15M" });
  }

  // session = context only, never the sole determinant
  if (cS !== null) {
    evidence.push({
      k: `session ${optSide} OI`,
      detail: `${cS > 0 ? "+" : ""}${Math.round(cS)} contracts since the session reference`,
      weight: 0, maxWeight: 0,
      source: "OI_SESSION",
    });
  }

  // premium behaviour distinguishes possible writing from buying
  const relevant = (inp.postures ?? []).filter((p) => strikes.includes(p.strike) && p.side === optSide);
  for (const p of relevant) {
    const writing = p.posture === "POSSIBLE_CALL_WRITING" || p.posture === "POSSIBLE_PUT_WRITING";
    const buying = p.posture === "POSSIBLE_CALL_BUYING" || p.posture === "POSSIBLE_PUT_BUYING";
    evidence.push({
      k: `premium @ ${p.strike}`,
      detail: p.note,
      // Premium-confirmed posture is directional evidence; raw OI change alone is not.
      weight: 0,
      maxWeight: 0,
      source: "PREMIUM",
    });
    if (writing && p.oiChange > 0) strengthening++;
    if ((buying && p.oiChange > 0) || (p.posture.includes("UNWINDING") && p.oiChange < 0)) weakening++;
  }

  // total OI concentration as background context
  const conc = (inp.totalOi ?? []).filter((t) => strikes.includes(t.strike));
  if (conc.length > 0) {
    const oi = conc.reduce((a, t) => a + ((optSide === "CE" ? t.ceOi : t.peOi) ?? 0), 0);
    const peak = Math.max(...(inp.totalOi ?? []).map((t) => (optSide === "CE" ? t.ceOi : t.peOi) ?? 0), 1);
    const ratio = oi / peak;
    evidence.push({
      k: `${optSide} OI concentration`,
      detail: `${Math.round(ratio * 100)}% of the peak ${optSide} OI at this expiry`,
      // Total OI concentration is scored once through the existing option-chain
      // component; this diagnostic row is not another score contribution.
      weight: 0,
      maxWeight: 0,
      source: "OI_TOTAL",
    });
  }
  return { evidence, strengthening, weakening };
}

/** Translate independent price behaviour + premium-confirmed posture into lifecycle state. */
function resolveState(
  side: "SUPPORT" | "RESISTANCE",
  strengthening: number,
  weakening: number,
  optionTrend: OptionChainSrTrend | null,
  priceConfirmed: boolean,
  accepted: boolean,
  score: number,
  coverage: number,
  structuralState: Zone["state"] | null
): SrState {
  const trendStrengthening = optionTrend === "STRENGTHENING";
  const trendWeakening = optionTrend === "WEAKENING";
  if (side === "SUPPORT") {
    if (accepted || structuralState === "BREAKDOWN_RISK") return "SUPPORT_BREAKDOWN_RISK";
    if (weakening > 0 || trendWeakening || structuralState === "WEAKENING") return "SUPPORT_WEAKENING";
    if (strengthening > 0 || trendStrengthening || structuralState === "STRENGTHENING") return "SUPPORT_STRENGTHENING";
    if (priceConfirmed && coverage >= 80 && score >= 80) return "STRONG_SUPPORT";
    return "WEAK_SUPPORT";
  }
  if (accepted || structuralState === "BREAKOUT_RISK") return "RESISTANCE_BREAKOUT_RISK";
  if (weakening > 0 || trendWeakening || structuralState === "WEAKENING") return "RESISTANCE_WEAKENING";
  if (strengthening > 0 || trendStrengthening || structuralState === "STRENGTHENING") return "RESISTANCE_STRENGTHENING";
  if (priceConfirmed && coverage >= 80 && score >= 80) return "STRONG_RESISTANCE";
  return "WEAK_RESISTANCE";
}

interface Candidate {
  price: number;
  lower: number;
  upper: number;
  side: "SUPPORT" | "RESISTANCE";
  provenance: "STRUCTURAL" | "OI_CANDIDATE" | "CONFLUENCE";
  priceConfirmed: boolean;
  evidence: SrEvidence[];
  strikes: number[];
  invalidation: string;
  structuralState: Zone["state"] | null;
  zone: Zone | null;
}

/** Merge structural + OI candidates, clustering levels that are effectively the same. */
function mergeCandidates(inp: UnifiedSrInput): Candidate[] {
  const spot = inp.spot;
  if (spot === null) return [];
  const atr = inp.atr && inp.atr > 0 ? inp.atr : Math.max(spot * 0.002, 0.05);
  const tol = atr * CLUSTER_ATR_FRACTION;
  const out: Candidate[] = [];

  // 1. price-structure zones (the only ones that may be price-confirmed)
  for (const z of inp.structural) {
    if (z.state === "BROKEN") continue; // never offer a traversed level as active
    const side: "SUPPORT" | "RESISTANCE" = z.mid < spot ? "SUPPORT" : "RESISTANCE";
    const reactions = z.touches.filter((t) => t.reaction !== "PASS").length;
    const ev: SrEvidence[] = [
      { k: "structural zone", detail: `${z.state.toLowerCase()} · ${z.confirmationStatus.toLowerCase()} (raw confluence ${z.score.toFixed(2)})`, weight: 0, maxWeight: 0, source: "STRUCTURE" },
    ];
    if (reactions > 0) ev.push({ k: "price reactions", detail: `${reactions} confirmed reaction(s) at this zone scored separately in the price-reaction component`, weight: 0, maxWeight: 0, source: "REACTION" });
    for (const s of z.sources.slice(0, 4)) {
      const src: SrEvidence["source"] = s.kind.startsWith("PROFILE") ? "PROFILE" : s.kind === "VWAP" ? "VWAP" : "STRUCTURE";
      ev.push({ k: s.kind.toLowerCase().replace(/_/g, " "), detail: s.detail, weight: 0, maxWeight: 0, source: src });
    }
    out.push({
      price: z.mid, lower: z.lower, upper: z.upper, side,
      provenance: z.provenanceGroup === "OI_CANDIDATE" ? "OI_CANDIDATE" : "STRUCTURAL",
      priceConfirmed: z.confirmationStatus === "CONFIRMED",
      evidence: ev,
      strikes: [],
      invalidation: `sustained close beyond ${round4(z.invalidation)}`,
      structuralState: z.state,
      zone: z,
    });
  }

  // 2. OI candidates — merge into a structural zone when they coincide,
  //    otherwise stand alone as explicitly unconfirmed candidates.
  for (const oz of inp.oiZones) {
    const side = oz.kind;
    const near = out.find((c) => c.side === side && Math.abs(c.price - oz.strike) <= tol);
    const oiEv: SrEvidence = {
      k: "OI concentration",
      detail: `${oz.classification.replace(/_/g, " ").toLowerCase()} at strike ${oz.strike} (diagnostic OI score ${oz.score.toFixed(0)}; not separately added to the final score)`,
      weight: 0,
      maxWeight: 0,
      source: "OI_TOTAL",
    };
    if (near) {
      // CONFLUENCE: price structure + OI agree at the same level
      near.provenance = near.provenance === "STRUCTURAL" ? "CONFLUENCE" : near.provenance;
      near.evidence.push(oiEv);
      near.strikes.push(oz.strike);
    } else {
      out.push({
        price: oz.strike, lower: oz.strike, upper: oz.strike, side,
        provenance: "OI_CANDIDATE",
        priceConfirmed: false, // OI alone is NEVER price-confirmed
        evidence: [oiEv],
        strikes: [oz.strike],
        invalidation: oz.invalidation,
        structuralState: null,
        zone: null,
      });
    }
  }
  return out;
}


const SCORE_WEIGHTS = {
  OPTIONS_TOTAL_OI: 5,
  OPTIONS_2M: 16,
  OPTIONS_5M: 19,
  OPTIONS_15M: 8,
  OPTIONS_SESSION: 5,
  STRIKE_MIGRATION: 5,
  MARKET_DEPTH: 14,
  STRUCTURE_CONTEXT: 10,
  PRICE_REACTION: 18,
} as const;

function getDepthScore(
  side: "SUPPORT" | "RESISTANCE",
  depth: UnifiedSrInput["depth"],
  now: number,
  levelPrice: number,
  spot: number,
  atr: number
): { score: number; detail: string } | null {
  // Upstox Full Market Quotes V3 supplies the current top-five book, not a
  // historical queue at every S/R price. Treat it as near-market pressure,
  // and decay its influence as the candidate moves away from current spot.
  const relevantDistance = Math.max(atr, spot * 0.001);
  const distance = Math.abs(levelPrice - spot);
  if (!depth || depth.levels === 0 || depth.quality !== "LIVE") return null;
  const ageMs = now - depth.capturedAt;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 15_000) return null;

  const bids = (depth.bids ?? []).filter((x) =>
    Number.isFinite(x.p) && x.p > 0 && Number.isFinite(x.q) && x.q > 0
  );
  const asks = (depth.asks ?? []).filter((x) =>
    Number.isFinite(x.p) && x.p > 0 && Number.isFinite(x.q) && x.q > 0
  );
  if (!bids.length || !asks.length) return null;

  // Use all populated levels; nearer quotes receive greater influence.
  const priceScale = Math.max(spot * 0.0005, atr * 0.05, 0.01);
  const weightedQty = (levels: typeof bids) => levels.reduce((sum, level) => {
    const priceDistance = Math.abs(level.p - spot);
    const priceWeight = Math.exp(-priceDistance / priceScale);
    return sum + level.q * priceWeight;
  }, 0);
  const bidQty = weightedQty(bids);
  const askQty = weightedQty(asks);
  const total = bidQty + askQty;
  if (!Number.isFinite(total) || total <= 0) return null;

  const aligned = side === "SUPPORT" ? bidQty : askQty;
  const rawScore = (aligned / total) * 100;
  // A valid live book remains a usable context input for every candidate.
  // Its directional influence fades to neutral over 3x the nearby-price scale;
  // do not drop the entire 14% component merely because a level is farther away.
  const proximity = Math.max(0, Math.min(1, 1 - distance / (relevantDistance * 3)));
  const score = 50 + (rawScore - 50) * proximity;
  return {
    score: Math.max(0, Math.min(100, score)),
    detail: `Upstox live top-${Math.max(bids.length, asks.length)} depth; ${side === "SUPPORT" ? "bid" : "ask"}-side weighted pressure ${rawScore.toFixed(1)}/100, distance influence ${(proximity * 100).toFixed(0)}%, age ${(ageMs / 1000).toFixed(1)}s. Context only; not resting liquidity proven at this S/R price.`,
  };
}

function getStructuralScores(zone: Zone | null): { context: number | null; reaction: number | null; detail: string } {
  if (!zone) return { context: null, reaction: null, detail: "No structural zone at this level" };
  const breakdown = zone.breakdown ?? [];
  const reactionCount = zone.touches.filter((t) => t.reaction !== "PASS").length;
  const reactionMeasured = zone.touches.length > 0;
  const reactionRaw = reactionMeasured
    ? (breakdown.length
      ? (breakdown.find((x) => x.k === "verified reactions")?.v ?? Math.min(2, reactionCount * 0.5))
      : Math.min(2, reactionCount * 0.5))
    : null;
  const contextRaw = breakdown.length
    ? breakdown.filter((x) => x.k !== "verified reactions").reduce((sum, x) => sum + x.v, 0)
    : zone.score;
  // Existing srEngine component maxima: source strength 2.2, recency 0.6,
  // profile confluence 0.8, multi-source confluence up to 1.5.
  return {
    context: Math.max(0, Math.min(100, contextRaw / 5.1 * 100)),
    reaction: reactionRaw === null ? null : Math.max(0, Math.min(100, reactionRaw / 2 * 100)),
    detail: `${reactionCount} verified reaction(s); ${zone.touches.length} observed zone touch(es); structural/profile context ${contextRaw.toFixed(2)} raw points`,
  };
}

function matchingOptionLevels(candidate: Candidate, inp: UnifiedSrInput, atr: number, spot: number): OptionChainSrLevel[] {
  const all = inp.optionLevels ?? [];
  if (!all.length) return [];
  const strikes = [...new Set(all.map((x) => x.strike))].sort((a, b) => a - b);
  const gaps = strikes.slice(1).map((x, i) => x - strikes[i]).filter((x) => x > 0).sort((a, b) => a - b);
  const interval = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  // Map the level to a small local strike cluster, not only one exact/near-exact strike.
  // This prevents ordinary strike spacing from making all OI evidence disappear.
  const tolerance = Math.max(interval * 2, atr * 1.5, spot * 0.0025);
  return all
    .filter((level) => level.side === candidate.side)
    .filter((level) => candidate.strikes.includes(level.strike) || Math.abs(level.strike - candidate.price) <= tolerance)
    .sort((a, b) => Math.abs(a.strike - candidate.price) - Math.abs(b.strike - candidate.price))
    .slice(0, 3);
}

function calculateScore(
  candidate: Candidate,
  optionLevels: OptionChainSrLevel[],
  depth: ReturnType<typeof getDepthScore>,
): { score: number; coverage: number; breakdown: UnifiedLevel["scoreBreakdown"] } {
  const structure = getStructuralScores(candidate.zone);

  const weightedLocalValue = (pick: (level: OptionChainSrLevel) => number | null): number | null => {
    const valid = optionLevels.map((level) => ({ level, value: pick(level) }))
      .filter((x): x is { level: OptionChainSrLevel; value: number } => x.value !== null);
    if (!valid.length) return null;
    // Nearest strikes have more influence, while adjacent strikes provide confirmation.
    const weights = valid.map(({ level }) => 1 / Math.max(Math.abs(level.strike - candidate.price), 1));
    const total = weights.reduce((a, b) => a + b, 0);
    return valid.reduce((sum, x, i) => sum + x.value * weights[i], 0) / total;
  };
  const optionEvidence = optionLevels.map((x) => `${x.strike}: ${x.writerSignal}, ${x.trend}`).join("; ");
  const optionParts = [
    { key: "TOTAL_OI", label: "Options total OI concentration", value: weightedLocalValue((x) => x.components.totalOi), max: 10, weight: SCORE_WEIGHTS.OPTIONS_TOTAL_OI, detail: "Nearby strike total CE/PE OI concentration" },
    { key: "OI_PREMIUM_2M", label: "2-minute OI + premium posture", value: weightedLocalValue((x) => x.components.rapid2m), max: 25, weight: SCORE_WEIGHTS.OPTIONS_2M, detail: "Nearby fast OI change confirmed by option premium direction" },
    { key: "OI_PREMIUM_5M", label: "5-minute OI + premium posture", value: weightedLocalValue((x) => x.components.oi5m), max: 25, weight: SCORE_WEIGHTS.OPTIONS_5M, detail: "Nearby short-term OI change confirmed by option premium direction" },
    { key: "OI_PREMIUM_15M", label: "15-minute OI + premium context", value: weightedLocalValue((x) => x.components.oi15m), max: 5, weight: SCORE_WEIGHTS.OPTIONS_15M, detail: "Nearby broader positioning context" },
    { key: "OI_SESSION", label: "Session cumulative OI", value: weightedLocalValue((x) => x.components.sessionOi), max: 5, weight: SCORE_WEIGHTS.OPTIONS_SESSION, detail: "Nearby session OI with fast writer confirmation" },
    { key: "STRIKE_MIGRATION", label: "Strike migration", value: weightedLocalValue((x) => x.components.migration), max: 5, weight: SCORE_WEIGHTS.STRIKE_MIGRATION, detail: "Nearby premium-confirmed strike migration" },
  ];

  const rows: Array<{ key: string; label: string; score: number | null; configuredWeight: number; detail: string }> = optionParts.map((part) => ({
    key: part.key,
    label: part.label,
    score: part.value === null ? null : Math.max(0, Math.min(100, part.value / part.max * 100)),
    configuredWeight: part.weight,
    detail: part.value === null
      ? `${part.detail} — unavailable`
      : `${part.detail} — ${part.value.toFixed(1)}/${part.max}; ${optionEvidence || "no nearby option strikes"}`,
  }));

  rows.push(
    { key: "MARKET_DEPTH", label: "Live market depth", score: depth?.score ?? null, configuredWeight: SCORE_WEIGHTS.MARKET_DEPTH, detail: depth?.detail ?? "Unavailable/stale/one-sided depth" },
    { key: "STRUCTURE_CONTEXT", label: "Structural / profile context", score: structure.context, configuredWeight: SCORE_WEIGHTS.STRUCTURE_CONTEXT, detail: structure.detail },
    { key: "PRICE_REACTION", label: "Verified price reactions", score: structure.reaction, configuredWeight: SCORE_WEIGHTS.PRICE_REACTION, detail: structure.detail },
  );

  const availableWeight = rows.reduce((sum, row) => sum + (row.score === null ? 0 : row.configuredWeight), 0);
  const breakdown = rows.map((row) => ({
    key: row.key, label: row.label, configuredWeight: round4(row.configuredWeight),
    // Fixed configured weights: missing inputs are NOT redistributed to other signals.
    weight: row.score === null ? 0 : round4(row.configuredWeight),
    score: row.score,
    contribution: row.score === null ? 0 : round4(row.score / 100 * row.configuredWeight),
    detail: row.detail,
  }));
  return {
    score: round4(breakdown.reduce((sum, row) => sum + row.contribution, 0)),
    coverage: round4(availableWeight),
    breakdown,
  };
}

// -------------------------------------------------------------------- main

export function buildUnifiedSR(inp: UnifiedSrInput): UnifiedSR {
  const now = inp.now ?? Date.now();
  const spot = inp.spot;
  const notes: string[] = [
    "IMMEDIATE levels are selected by proximity; PRIMARY levels by confluence strength — they are deliberately different rules and may differ.",
    "OI-only levels remain candidates until actual price action confirms them; OI by itself never confirms a level.",
    "Weights (CVD excluded): options OI+premium 58% (total OI 5%, 2m 16%, 5m 19%, 15m 8%, session 5%, migration 5%); live nearby depth 14%; structural/profile context 10%; verified price reactions 18%.",
    "2m and 5m OI+premium posture carry the largest individual weights. Premium is already embedded in the posture score and is not counted again.",
    "Unavailable inputs are not redistributed. Score is the weighted contribution against the fixed 100-point allocation; coverage reports available configured weight.",
    "Live two-sided top-five depth contributes to every candidate; directional influence decays to neutral over 3x max(1 ATR, 0.1% of spot), and stale/one-sided depth is unavailable.",
    "No new Futures OI feed/engine or provider request is added in this scoring update.",
  ];

  if (spot === null || !Number.isFinite(spot)) {
    return {
      instrumentKey: inp.instrumentKey, spot: null,
      immediateSupport: null, primarySupport: null, immediateResistance: null, primaryResistance: null,
      all: [], unavailable: { support: "no spot price reference", resistance: "no spot price reference" },
      notes, updatedAt: now,
    };
  }

  const atr = inp.atr && inp.atr > 0 ? inp.atr : Math.max(spot * 0.002, 0.05);
  const merged = mergeCandidates(inp);
  const levels: UnifiedLevel[] = [];

  for (const c of merged) {
    /**
     * Enforce correct sidedness against the representative price. A zone
     * whose band straddles spot is RE-SIDED rather than discarded, so a level
     * price is pressing into is never silently dropped from the output.
     */
    if (c.side === "SUPPORT" && c.price > spot) c.side = "RESISTANCE";
    if (c.side === "RESISTANCE" && c.price < spot) c.side = "SUPPORT";

    const oi = evaluateOiBehaviour(c.side, c.strikes, inp);
    const optionLevels = matchingOptionLevels(c, inp, atr, spot);
    const depth = getDepthScore(c.side, inp.depth, now, c.price, spot, atr);
    const scored = calculateScore(c, optionLevels, depth);
    const evidence = [...c.evidence, ...oi.evidence];

    for (const part of scored.breakdown) {
      evidence.push({
        k: part.label,
        detail: part.detail,
        weight: part.contribution,
        maxWeight: part.configuredWeight,
        source: part.key.startsWith("OI_") || part.key === "TOTAL_OI" || part.key === "STRIKE_MIGRATION" ? "PREMIUM"
          : part.key === "MARKET_DEPTH" ? "DEPTH"
          : part.key === "PRICE_REACTION" ? "REACTION" : "STRUCTURE",
      });
    }

    // "accepted beyond" = price has moved decisively through the level
    const accepted = c.side === "SUPPORT" ? spot < c.lower - atr * 0.5 : spot > c.upper + atr * 0.5;
    const state = resolveState(
      c.side, oi.strengthening, oi.weakening, optionLevels.some((x) => x.trend === "STRENGTHENING") ? "STRENGTHENING" : optionLevels.some((x) => x.trend === "WEAKENING") ? "WEAKENING" : optionLevels[0]?.trend ?? null,
      c.priceConfirmed, accepted, scored.score, scored.coverage, c.structuralState
    );
    const strengthLabel: UnifiedLevel["strengthLabel"] = !c.priceConfirmed
      ? "UNCONFIRMED"
      : scored.coverage < 80 ? "LOW_COVERAGE"
      : scored.score >= 80 ? "STRONG"
      : scored.score >= 60 ? "MODERATE"
      : scored.score >= 40 ? "WEAK" : "VERY_WEAK";

    levels.push({
      id: `${inp.instrumentKey}|${c.side}|${round4(c.price)}`,
      role: c.side === "SUPPORT" ? "IMMEDIATE_SUPPORT" : "IMMEDIATE_RESISTANCE", // refined below
      side: c.side,
      price: round4(c.price),
      lower: round4(c.lower),
      upper: round4(c.upper),
      distancePct: round4(((c.price - spot) / spot) * 100),
      state,
      score: scored.score,
      strengthLabel,
      coverage: scored.coverage,
      scoreBreakdown: scored.breakdown,
      provenance: c.provenance,
      priceConfirmed: c.priceConfirmed,
      confirmation: c.priceConfirmed ? "CONFIRMED" : "CANDIDATE",
      evidence,
      contributingStrikes: [...new Set(c.strikes)],
      invalidation: c.invalidation,
      updatedAt: now,
    });
  }

  const supports = levels.filter((l) => l.side === "SUPPORT");
  const resistances = levels.filter((l) => l.side === "RESISTANCE");

  // IMMEDIATE = proximity (nearest to spot), tie-break on confirmation then score
  const byProximity = (a: UnifiedLevel, b: UnifiedLevel) => {
    const da = Math.abs(a.price - spot);
    const db = Math.abs(b.price - spot);
    if (Math.abs(da - db) > 1e-9) return da - db;
    if (a.priceConfirmed !== b.priceConfirmed) return a.priceConfirmed ? -1 : 1;
    return b.score - a.score;
  };
  // PRIMARY = strength (highest confluence), tie-break on proximity
  const byStrength = (a: UnifiedLevel, b: UnifiedLevel) =>
    b.score - a.score || Math.abs(a.price - spot) - Math.abs(b.price - spot);

  const immediateSupportCandidate = [...supports].sort(byProximity)[0] ?? null;
  const immediateResistanceCandidate = [...resistances].sort(byProximity)[0] ?? null;

  // Hysteresis: keep the incumbent primary unless a challenger clears the margin
  const pickPrimary = (pool: UnifiedLevel[], prev: UnifiedLevel | null): UnifiedLevel | null => {
    const sorted = [...pool].sort(byStrength);
    const top = sorted[0] ?? null;
    if (!top || !prev) return top;
    const incumbent = pool.find((l) => Math.abs(l.price - prev.price) < 1e-9);
    if (!incumbent) return top;
    return top.score >= incumbent.score + REPLACE_MARGIN ? top : incumbent;
  };
  const primarySupportCandidate = pickPrimary(supports, inp.previous?.primarySupport ?? null);
  const primaryResistanceCandidate = pickPrimary(resistances, inp.previous?.primaryResistance ?? null);
  const immediateSupport = immediateSupportCandidate ? { ...immediateSupportCandidate, role: "IMMEDIATE_SUPPORT" as const } : null;
  const immediateResistance = immediateResistanceCandidate ? { ...immediateResistanceCandidate, role: "IMMEDIATE_RESISTANCE" as const } : null;
  const primarySupport = primarySupportCandidate ? { ...primarySupportCandidate, role: "PRIMARY_SUPPORT" as const } : null;
  const primaryResistance = primaryResistanceCandidate ? { ...primaryResistanceCandidate, role: "PRIMARY_RESISTANCE" as const } : null;

  return {
    instrumentKey: inp.instrumentKey,
    spot,
    immediateSupport,
    primarySupport,
    immediateResistance,
    primaryResistance,
    all: levels.sort((a, b) => a.price - b.price),
    unavailable: {
      support: supports.length === 0 ? "no valid support zone below the current price" : null,
      resistance: resistances.length === 0 ? "no valid resistance zone above the current price" : null,
    },
    notes,
    updatedAt: now,
  };
}
