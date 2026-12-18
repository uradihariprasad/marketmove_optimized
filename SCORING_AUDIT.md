# Dynamic Support / Resistance scoring update — CVD excluded

## Scope

This update removes Delta/CVD from the unified S/R strength score because a dependable, directly accessible CVD feed is not available for this scoring decision. The S/R score uses only existing project inputs: structural zones, option-chain OI/premium calculations, current quote depth and verified price reactions. It adds no Futures OI feed/engine, no new indicators and no provider requests. CVD-related functionality elsewhere in the application is not removed; it simply has **zero weight in this unified S/R score**.

## Configured 100-point model

| Input | Weight | Rationale |
|---|---:|---|
| Options total OI concentration | 5% | Existing position concentration; not directional by itself |
| 2-minute OI + premium posture | 16% | Rapid positioning signal for scalping |
| 5-minute OI + premium posture | 19% | Highest individual weight; confirms short-term positioning persistence |
| 15-minute OI + premium posture | 8% | Broader context and noise filtering |
| Session cumulative OI, with fast writer confirmation | 5% | Counts session build only when 2m/5m premium posture confirms writing |
| Strike migration | 5% | Contextual movement of premium-confirmed writing concentration |
| Live market depth | 14% | Fresh two-sided bid/ask quantities; directional influence decays toward neutral with distance from spot |
| Structural / profile context | 10% | Existing swings, previous-session levels, VWAP and approximate profile confluence |
| Verified price reactions | 18% | Actual historical bounce/rejection at the zone |
| **Total** | **100%** | |

Options-related inputs total 58%. CVD/Delta contributes 0%; its former 10% has been redistributed to 2m OI+premium (+1), 5m OI+premium (+1), 15m OI+premium (+1), market depth (+2), structural/profile context (+2), and verified price reactions (+3).

Premium is already embedded in each OI+premium posture classification and is not awarded a second independent bonus.

## Calculation and display

Each available factor is normalized to 0–100. Its configured weight is applied against the fixed 100-point allocation. Missing components are not redistributed to the remaining factors:

`final score = sum((component_score / 100) × configured_weight)` (fixed 100-point denominator)

`coverage = sum(available_configured_weights)`

Unavailable components contribute no points and their configured weight remains uncovered; it is not redistributed. The UI exposes each factor's component score, configured weight, applied weight, points contributed to the final score, raw evidence, and total data coverage. CVD/flow is not a scoring component. The displayed contribution points add up to the final score, subject to rounding. Option evidence is mapped from up to three nearest same-side strikes within a bounded local strike radius, using distance-weighted aggregation rather than requiring an exact strike-price match.

## Strength and behaviour are separate

Strength label:
- STRONG: price-confirmed, coverage >=80, score >=80
- MODERATE: price-confirmed, coverage >=80, score >=60
- WEAK: price-confirmed, coverage >=80, score >=40
- VERY_WEAK: price-confirmed, coverage >=80, score <40
- LOW_COVERAGE: price-confirmed but coverage <80
- UNCONFIRMED: no qualifying price confirmation

The state badge separately reports STRENGTHENING, WEAKENING, breakout risk or breakdown risk. Thus a strong level can simultaneously be strengthening or weakening. An OI-only candidate is never labelled STRONG before price confirmation.

## Data limitations

- Top-of-book depth is displayed resting liquidity, not executed buying/selling or aggressor-side flow; it can change quickly and may be unavailable for some instruments. The unified scorer uses it only as contextual bid/ask pressure with freshness and distance decay.
- OI/premium positioning labels are candidates, not proof of trader identity or intent.
- CVD is excluded from this score; any CVD shown elsewhere remains an estimated proxy unless a trade-level aggressor-side feed is available.
- The current unified pipeline does not consume Futures OI or option Greeks as separate scoring inputs. No new Futures implementation was added, per request.
- Scores are confluence measures, not calibrated probabilities. The weights and thresholds require historical out-of-sample validation before being treated as production-grade.

## UI level selection correction

The prominent S/R scoring cards now render `chart.unifiedSR` levels—the exact merged levels also drawn by the chart. The standalone option-chain strike cards are no longer presented as a second independent S/R map. Option-chain migration and rapid OI alerts remain diagnostics; option-chain OI/premium evidence contributes only when the unified engine maps it to an existing merged chart level. If the same exact level is selected as both immediate and primary on one side, the UI renders it once with both role labels rather than duplicating the card.

## Score refresh cadence

The S/R Map now calls the lightweight `/api/sr/levels` endpoint every 5 seconds. That endpoint re-runs `getUnifiedSR()` against the existing cached structural analysis, latest quote/depth snapshot, and latest cached OI/premium windows, then updates only the score payload in the UI. It does not refetch candles and does not make an additional Upstox request. The full chart/candle payload refreshes every 5 seconds. Option-chain diagnostics are refreshed from cached chain observations; the provider chain itself defaults to a 30-second cadence.

A 5-second score recomputation is not a guarantee that every source has new data every 5 seconds: quote and option-chain ingestion remain governed by the existing rate-limited scheduler. Each component's freshness/availability gates still apply; stale or unavailable inputs must not be presented as fresh evidence. The displayed `updatedAt` is the score computation time, not proof that every input was newly received at that instant.


## Data acquisition and coverage interpretation

- Unified S/R consumes the existing shared Upstox quote cache, timestamped option-chain history, premium deltas, OI windows, structural zones, and profile/reaction evidence. It does not make duplicate provider calls from the scoring endpoint.
- The option-chain S/R builder retains every listed strike in the analytical ladder (it no longer drops strikes below an arbitrary 18% OI concentration cutoff). Option evidence is now mapped to up to three nearest same-side option strikes inside a bounded local radius around each existing structural level. Their component values are distance-weighted; exact equality between a chart price and an option strike is not required.
- A missing 2m/5m/15m window is a history-collection issue until enough genuine timestamped snapshots exist; the engine must not fabricate a delta by scaling another window.
- Market depth is a current-book context input, not liquidity observed at every S/R price. Fresh two-sided depth contributes with directional influence decaying toward neutral as distance increases; stale or one-sided depth is unavailable.
- Structural/profile context and verified price reactions require an existing structural zone. An OI-only candidate cannot be given fabricated price-reaction evidence.
- Quote snapshots are batched on the 5-second quote scheduler using Upstox Full Market Quotes V3 (up to 500 keys/request). Option-chain snapshots prioritize indices and the focused underlying, while the remaining option-enabled F&O equities rotate (currently two equities per chain cycle). Therefore it is not accurate to claim every F&O option chain is refreshed every 5 seconds; inspect the per-underlying chain timestamp/status for the selected instrument.
- Coverage is evidence availability for that specific level, not overall Upstox connectivity and not accuracy probability. The score is calculated against fixed configured weights; unavailable factors are not redistributed.
- A minimum 80% coverage is required for confirmed absolute strength labels. Below 80%, the raw fixed-weight score remains visible but is labelled LOW_COVERAGE (or UNCONFIRMED if price has not confirmed the level).


## 5-second quote/depth + chart interaction update

- `fetchQuotes()` now calls the official Full Market Quotes V3 endpoint `/v3/market-quote/quotes?instrument_key=...`; response keys are resolved using `instrument_token`, and only populated bid/ask price-quantity levels are retained.
- Quote batches now allow up to 500 instruments per request as documented by Upstox. Default quote/scanner cadence is 5 seconds; option-chain snapshots remain on a 30-second minimum cadence within the shared request budget. This is deliberate: scoring can recompute every 5 seconds, but option OI/premium evidence only changes when a new chain snapshot is received.
- Market depth score uses weighted top-five bid/ask quantities, checks two-sided data/freshness, and decays toward neutral as the S/R level moves away from spot. It is a near-market pressure proxy, not a claim that the book contains orders at the structural level.
- Price-reaction coverage is unavailable until the structural zone has at least one observed touch. A touch classified as PASS is a valid observed zero; no touches are not a measured zero.
- Stale option-chain snapshots no longer feed option score components. Individual option component fields are nulled when the provider chain is not LIVE, and the unified engine passes the component rows through so one unavailable component does not suppress unrelated valid rows.
- The chart and score panel refresh every 5 seconds. Once the user wheels, drags, or touches the chart, the visible time range is captured and restored after every data/overlay update. The retained chart history was extended to 500 candles so ordinary refreshes do not quickly discard a user's viewed region. Before manual interaction, the chart follows the live edge; after interaction, automatic refresh does not reset zoom or pan.
- The 100-point configured allocation is always fully represented in the breakdown. Actual evidence coverage is not forced to 100%: unavailable/stale sources remain uncovered rather than receiving invented scores.


## Provider request budget correction (2026-12-18)

Upstox Standard API quotas apply across scheduled REST requests. The adapter now serializes all quote, option-chain and candle requests through a shared rolling-window limiter with safety headroom (45/sec, 450/minute, 1,800/30 minutes). Quote/depth target cadence remains 5 seconds; option chains default to 30 seconds; one-minute candle fetches are cached for 30 seconds. The 5-second S/R recomputation uses cached source observations and does not imply every source receives a fresh provider snapshot every 5 seconds.

Depth now carries its own receive timestamp. An LTP-only response cannot refresh the age of a retained depth book; old depth expires under the scorer freshness gate. Missing option OI is kept null and is not converted into a zero session baseline.


## Final source review (2026-12-18)

- Fixed a depth-freshness bug: an LTP-only quote no longer renews the timestamp of a retained order book. Depth has its own provider snapshot timestamp; the score and chart depth display expire it after 15 seconds.
- Fixed a coverage denominator bug: quote coverage counts only F&O equity instruments, so priority index/futures quotes cannot inflate equity coverage above 100%.
- Fixed session OI baseline handling: missing CE/PE OI is omitted from the baseline map and persisted as NULL rather than converted to zero.
- The provider adapter now applies a shared rolling request budget to scheduled quote, option-chain and candle requests, with headroom below documented Upstox Standard API limits.
- The one-minute candle cache is 30 seconds and analysis is recomputed every 5 seconds. When a provider-backed candle is still forming, its high/low/close are updated from a fresh LTP; open and volume are never fabricated.
- Chart zoom/pan is restored by timestamp range, not logical bar indexes, so adding/removing bars is less likely to shift the user's selected view.
- OI history remains in-memory and is not hydrated from `oi_snapshots` after a process restart. The 2m/5m/15m windows therefore warm up again after restart; persisted rows are audit history only in this build.
- Full production build and Vitest execution were not possible in this environment because npm dependencies could not be installed. Static TypeScript parsing showed no new diagnostics in the edited market engine modules beyond missing dependency/type packages and one pre-existing implicit-any diagnostic.
