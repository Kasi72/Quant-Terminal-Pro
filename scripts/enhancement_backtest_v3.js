'use strict';
/**
 * enhancement_backtest_v3.js
 * 8 win-rate enhancement candidates — comprehensive OOS backtest.
 *
 * OPTIONS TESTED:
 *   #1  VF Exit SL Tighten     — SL 5×→3×/2.5×ATR (high-confidence fix for PF=1.20)
 *   #2  MP TP Raise            — TP 4%→5/6/7% (MFE50=7.1% gap exploitation)
 *   #3  CC Micro-Exit          — TP=2-4%, SL=1-2× (coil pop capture vs over-stay)
 *   #4  CC UC65 Quality Stack  — UC≥65 + micro-exit combined
 *   #5  MP Zone Proximity      — maxCloseAboveZonePct 8→5/3% (tighter breakout gate)
 *   #6  EMA UC Gate            — minUC=45/50/55 on EMA archetype
 *   #7  ORS Signal Tightening  — minOrsScore 68→70/72/75, maxRsi2 7→5
 *   #8  VF Bear Regime Gate    — suppress VF when Nifty 10d < -3/-4/-5%
 *
 * OOS: 2023-01-01 onward | Data: NIFTY ALL1783
 * Output: scripts/results/enhancement_backtest_v3.txt
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const DATA_DIR   = process.env.DATA_DIR   || 'C:/Users/drkkr/Downloads/NIFTY ALL1783';
const ENGINE_DIR = process.env.ENGINE_DIR || path.join(__dirname, '_compiled_current');
const WORKERS    = Number(process.env.WORKERS || Math.min(os.cpus().length, 12));
const OOS_START  = Date.parse('2023-01-01') / 1000;
const WINDOW     = 300;

// ─── config spec ─────────────────────────────────────────────────────────────
// Fields:
//   key           — PARAM_SETS key
//   label         — display label
//   tp            — take-profit % from entry
//   sl            — stop-loss ATR multiplier
//   hold          — max hold bars
//   minUC         — min ucScore (null = no gate)
//   stageFilter   — Set of allowed stages (null = default actionable)
//   stageSource   — required stageSource ('pattern'|null = any)
//   maxZonePct    — max closeAboveZonePct on the signal (null = no gate)
//   minOrsScore   — min orsScore for ORS signals (null = no gate)
//   maxOrsRsi2    — max rsi2 for ORS signals (null = no gate)
//   niftyBearGate — skip if Nifty 10d return < threshold% (null = no gate)
// ─────────────────────────────────────────────────────────────────────────────
const ACTIONABLE = new Set(['BUY','STRONG_BUY','ULTRA_STRONG_BUY','PRE_BREAKOUT']);
const BUY_PLUS   = new Set(['BUY','STRONG_BUY','ULTRA_STRONG_BUY']);
const SB_PLUS    = new Set(['STRONG_BUY','ULTRA_STRONG_BUY']);

const CONFIGS = [

  // ══════════════════════════════════════════════════════════════════════════
  // #1  VF Exit SL Tighten — fix PF=1.20 (avg winner = 41% of avg loser)
  //     Baseline: TP=4%/SL=5×/H=20, patternOnly
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_deployable_20plus', label: 'VF-Base(SL5)',    tp: 4, sl: 5.0, hold: 20, stageSource: 'pattern' },
  { key: 'optimized_deployable_20plus', label: 'VF-SL3',          tp: 4, sl: 3.0, hold: 20, stageSource: 'pattern' },
  { key: 'optimized_deployable_20plus', label: 'VF-SL25',         tp: 4, sl: 2.5, hold: 20, stageSource: 'pattern' },
  { key: 'optimized_deployable_20plus', label: 'VF-SL3-H15',      tp: 4, sl: 3.0, hold: 15, stageSource: 'pattern' },
  { key: 'optimized_deployable_20plus', label: 'VF-TP5-SL3',      tp: 5, sl: 3.0, hold: 20, stageSource: 'pattern' },

  // ══════════════════════════════════════════════════════════════════════════
  // #2  MP TP Raise — exploit MFE50=7.1% gap (current TP=4% leaves ~3% on table)
  //     Baseline uses current production gates: minUC=55, SB_PLUS only
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_elite_10plus', label: 'MP-Base(TP4)',   tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS },
  { key: 'optimized_elite_10plus', label: 'MP-TP5',         tp: 5, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS },
  { key: 'optimized_elite_10plus', label: 'MP-TP6',         tp: 6, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS },
  { key: 'optimized_elite_10plus', label: 'MP-TP7',         tp: 7, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS },
  { key: 'optimized_elite_10plus', label: 'MP-TP6-H20',     tp: 6, sl: 4.0, hold: 20, minUC: 55, stageFilter: SB_PLUS },

  // ══════════════════════════════════════════════════════════════════════════
  // #3  CC Micro-Exit — coil pop capture (all higher exits have PF<1.1)
  //     Hypothesis: CC delivers 2-3% reliably then fails; quick exit captures edge
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_highprecision_15plus', label: 'CC-Base(TP10)',    tp: 10, sl: 4.0, hold: 15, minUC: 50 },
  { key: 'optimized_highprecision_15plus', label: 'CC-TP3-SL15-H5',  tp:  3, sl: 1.5, hold:  5, minUC: 50 },
  { key: 'optimized_highprecision_15plus', label: 'CC-TP3-SL15-H8',  tp:  3, sl: 1.5, hold:  8, minUC: 50 },
  { key: 'optimized_highprecision_15plus', label: 'CC-TP2-SL10-H3',  tp:  2, sl: 1.0, hold:  3, minUC: 50 },
  { key: 'optimized_highprecision_15plus', label: 'CC-TP4-SL20-H8',  tp:  4, sl: 2.0, hold:  8, minUC: 50 },
  { key: 'optimized_highprecision_15plus', label: 'CC-TP3-SL20-H5',  tp:  3, sl: 2.0, hold:  5, minUC: 50 },

  // ══════════════════════════════════════════════════════════════════════════
  // #4  CC UC65 Quality Stack — combine UC quality gate + micro-exit
  //     UC gate alone (UC65) → WR=34%, PF=1.12 at TP=10; test with micro-exit
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_highprecision_15plus', label: 'CC-UC65-Base',      tp: 10, sl: 4.0, hold: 15, minUC: 65 },
  { key: 'optimized_highprecision_15plus', label: 'CC-UC65-TP3-SL15',  tp:  3, sl: 1.5, hold:  5, minUC: 65 },
  { key: 'optimized_highprecision_15plus', label: 'CC-UC65-TP3-SL20',  tp:  3, sl: 2.0, hold:  5, minUC: 65 },
  { key: 'optimized_highprecision_15plus', label: 'CC-UC70-TP3-SL15',  tp:  3, sl: 1.5, hold:  5, minUC: 70 },
  { key: 'optimized_highprecision_15plus', label: 'CC-UC70-TP3-SL20',  tp:  3, sl: 2.0, hold:  5, minUC: 70 },

  // ══════════════════════════════════════════════════════════════════════════
  // #5  MP Zone Proximity — tighter breakout gate (maxCloseAboveZonePct 8→5/3%)
  //     Closer to zone top = better R:R; param set already allows up to 8%
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_elite_10plus', label: 'MP-Zone8(base)',   tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS, maxZonePct: null },
  { key: 'optimized_elite_10plus', label: 'MP-Zone6',         tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS, maxZonePct: 6.0 },
  { key: 'optimized_elite_10plus', label: 'MP-Zone5',         tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS, maxZonePct: 5.0 },
  { key: 'optimized_elite_10plus', label: 'MP-Zone4',         tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS, maxZonePct: 4.0 },
  { key: 'optimized_elite_10plus', label: 'MP-Zone3',         tp: 4, sl: 4.0, hold: 15, minUC: 55, stageFilter: SB_PLUS, maxZonePct: 3.0 },

  // ══════════════════════════════════════════════════════════════════════════
  // #6  EMA UC Gate — no UC gate currently; test minUC=45/50/55
  //     After vol gate: WR=78.9%, n=19. UC gate should raise quality floor.
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_ultraselective_8plus', label: 'EMA-Base(noUC)',  tp: 3, sl: 2.5, hold: 15, minUC: null },
  { key: 'optimized_ultraselective_8plus', label: 'EMA-UC45',        tp: 3, sl: 2.5, hold: 15, minUC: 45 },
  { key: 'optimized_ultraselective_8plus', label: 'EMA-UC50',        tp: 3, sl: 2.5, hold: 15, minUC: 50 },
  { key: 'optimized_ultraselective_8plus', label: 'EMA-UC55',        tp: 3, sl: 2.5, hold: 15, minUC: 55 },
  { key: 'optimized_ultraselective_8plus', label: 'EMA-UC50-TP5',    tp: 5, sl: 2.5, hold: 15, minUC: 50 },

  // ══════════════════════════════════════════════════════════════════════════
  // #7  ORS Signal Tightening — push minOrsScore 68→72/75, maxRsi2 7→5
  //     Current: 96.6% WR, n=29, PF=16.55 (TP3-H8 production config)
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'ors_prime_reversal', label: 'ORS-Base(Sc68)',   tp: 3, sl: 2.5, hold: 8, minUC: null },
  { key: 'ors_prime_reversal', label: 'ORS-Score70',      tp: 3, sl: 2.5, hold: 8, minOrsScore: 70 },
  { key: 'ors_prime_reversal', label: 'ORS-Score72',      tp: 3, sl: 2.5, hold: 8, minOrsScore: 72 },
  { key: 'ors_prime_reversal', label: 'ORS-Score75',      tp: 3, sl: 2.5, hold: 8, minOrsScore: 75 },
  { key: 'ors_prime_reversal', label: 'ORS-RSI5',         tp: 3, sl: 2.5, hold: 8, maxOrsRsi2: 5 },
  { key: 'ors_prime_reversal', label: 'ORS-Sc72-RSI5',    tp: 3, sl: 2.5, hold: 8, minOrsScore: 72, maxOrsRsi2: 5 },
  { key: 'ors_prime_reversal', label: 'ORS-Sc72-TP2',     tp: 2, sl: 2.5, hold: 8, minOrsScore: 72 },

  // ══════════════════════════════════════════════════════════════════════════
  // #8  VF Bear Regime Gate — suppress VF in strong bear (Nifty 10d < threshold)
  //     Hypothesis: VF losses cluster in bear regimes; UC soft gate not enough
  // ══════════════════════════════════════════════════════════════════════════
  { key: 'optimized_deployable_20plus', label: 'VF-AllRegimes',  tp: 4, sl: 5.0, hold: 20, stageSource: 'pattern' },
  { key: 'optimized_deployable_20plus', label: 'VF-NoBear3',     tp: 4, sl: 5.0, hold: 20, stageSource: 'pattern', niftyBearGate: -3 },
  { key: 'optimized_deployable_20plus', label: 'VF-NoBear4',     tp: 4, sl: 5.0, hold: 20, stageSource: 'pattern', niftyBearGate: -4 },
  { key: 'optimized_deployable_20plus', label: 'VF-NoBear5',     tp: 4, sl: 5.0, hold: 20, stageSource: 'pattern', niftyBearGate: -5 },
  // VF-SL3 combined with bear gate (best of both)
  { key: 'optimized_deployable_20plus', label: 'VF-SL3-NoBear4', tp: 4, sl: 3.0, hold: 20, stageSource: 'pattern', niftyBearGate: -4 },
];

// ─── helpers ─────────────────────────────────────────────────────────────────
function parseCSV(fp) {
  const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/), out = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',').map(x => x.trim());
    if (p.length < 5) continue;
    const ts = Date.parse(p[0]), o = +p[1], h = +p[2], l = +p[3], c = +p[4], v = +(p[5] || 0);
    if (!Number.isFinite(ts) || o <= 0 || h < l) continue;
    out.push({ ts: Math.floor(ts / 1000), o, h, l, c, v: Math.max(0, v) });
  }
  out.sort((a, b) => a.ts - b.ts);
  const d = [];
  for (const x of out) {
    if (d.length && d[d.length - 1].ts === x.ts) d[d.length - 1] = x;
    else d.push(x);
  }
  return d;
}

function atr14Array(c) {
  const out = new Array(c.length).fill(0);
  if (c.length <= 15) return out;
  const tr = [0];
  for (let i = 1; i < c.length; i++)
    tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i-1].c), Math.abs(c[i].l - c[i-1].c)));
  let s = 0; for (let i = 1; i <= 14; i++) s += tr[i]; out[14] = s / 14;
  for (let i = 15; i < c.length; i++) out[i] = (out[i-1] * 13 + tr[i]) / 14;
  return out;
}

function simExit(fwd, tpPct, stop, hold) {
  const entry = fwd[0].o, tgt = entry * (1 + tpPct / 100);
  const end = Math.min(hold, fwd.length);
  for (let j = 0; j < end; j++) {
    const b = fwd[j];
    if (b.o <= stop) return [(b.o - entry) / entry * 100, 'stop'];
    if (b.l <= stop) return [(stop - entry) / entry * 100, 'stop'];
    if (b.o >= tgt)  return [(b.o - entry) / entry * 100, 'tp'];
    if (b.h >= tgt)  return [tpPct, 'tp'];
  }
  return [(fwd[end - 1].c - entry) / entry * 100, 'time'];
}

// Build a ts→index map for Nifty data for fast 10d return lookup
function buildNiftyMap(niftyCandles) {
  // Map: ts (unix sec) → index
  const map = new Map();
  for (let i = 0; i < niftyCandles.length; i++) map.set(niftyCandles[i].ts, i);
  return map;
}

function nifty10dReturn(niftyCandles, niftyMap, signalTs) {
  // Find the nifty bar closest to signalTs (same day or just before)
  // Simple: iterate back up to 5 days to find the bar
  let idx = -1;
  for (let d = 0; d <= 5; d++) {
    // Try exact ts match by scanning nearby bars
    const ts = signalTs - d * 86400;
    if (niftyMap.has(ts)) { idx = niftyMap.get(ts); break; }
  }
  if (idx < 0) {
    // fallback: binary search for nearest bar at or before signalTs
    let lo = 0, hi = niftyCandles.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (niftyCandles[mid].ts <= signalTs) lo = mid; else hi = mid;
    }
    idx = niftyCandles[lo].ts <= signalTs ? lo : -1;
  }
  if (idx < 10) return null; // not enough history
  const cur = niftyCandles[idx].c;
  const prev = niftyCandles[idx - 10].c;
  return (cur - prev) / prev * 100;
}

// ─── worker thread ───────────────────────────────────────────────────────────
if (!isMainThread) {
  const eng = require(path.join(workerData.ENGINE, 'stockEngine.js'));

  // Reconstruct nifty data from workerData
  const niftyCandles = workerData.niftyCandles || [];
  const niftyMap = buildNiftyMap(niftyCandles);
  const hasNifty = niftyCandles.length > 0;

  const out = [];

  for (const fp of workerData.files) {
    let c; try { c = parseCSV(fp); } catch { continue; }
    if (c.length < WINDOW + 30) continue;
    const atr = atr14Array(c);
    const sym = path.basename(fp, '.csv');
    const nextBar = {};
    for (const cfg of CONFIGS) nextBar[cfg.label] = 0;

    for (let i = WINDOW - 1; i < c.length - 3; i++) {
      if (c[i].ts < OOS_START) continue;
      if (CONFIGS.every(cfg => i < nextBar[cfg.label])) continue;

      const w = c.slice(i - WINDOW + 1, i + 1);
      let multi;
      try { multi = eng.analyzeStockMulti(w, sym); } catch { continue; }

      const confluenceScore = multi.best?.confluenceScore ?? 0;

      // Pre-compute Nifty 10d return for this bar
      let niftyRet = null;
      if (hasNifty) {
        niftyRet = nifty10dReturn(niftyCandles, niftyMap, c[i].ts);
      }

      for (const cfg of CONFIGS) {
        if (i < nextBar[cfg.label]) continue;

        const r = multi.byParamSet[cfg.key];
        if (!r) continue;

        // Stage filter
        const allowedStages = cfg.stageFilter || new Set(['BUY','STRONG_BUY','ULTRA_STRONG_BUY','PRE_BREAKOUT']);
        if (!allowedStages.has(r.stage)) continue;

        // UC gate
        if (cfg.minUC != null && (r.ucScore ?? 0) < cfg.minUC) continue;

        // stageSource gate
        if (cfg.stageSource != null && r.stageSource !== cfg.stageSource) continue;

        // Zone proximity gate — access closeAboveZonePct from result
        if (cfg.maxZonePct != null) {
          const pct = r.closeAboveZonePct ?? r.zone?.closeAbovePct ?? null;
          if (pct != null && pct > cfg.maxZonePct) continue;
          // if field missing, pass through (don't silently filter nothing)
        }

        // ORS score gate — access from result
        if (cfg.minOrsScore != null) {
          const score = r.orsScore ?? r.ors?.score ?? null;
          if (score == null || score < cfg.minOrsScore) continue;
        }

        // ORS RSI2 gate
        if (cfg.maxOrsRsi2 != null) {
          const rsi2 = r.rsi2 ?? r.ors?.rsi2 ?? null;
          if (rsi2 == null || rsi2 > cfg.maxOrsRsi2) continue;
        }

        // Nifty bear regime gate
        if (cfg.niftyBearGate != null) {
          if (!hasNifty) continue; // no data = skip entire group
          if (niftyRet != null && niftyRet < cfg.niftyBearGate) continue;
        }

        const fwd = c.slice(i + 1, i + 1 + cfg.hold + 2);
        if (fwd.length < 3) continue;

        // bad-data guard
        let bad = false;
        for (let j = 0; j < fwd.length; j++) {
          const prevC = j === 0 ? c[i].c : fwd[j-1].c;
          if (fwd[j].o / prevC > 1.5 || fwd[j].o / prevC < 0.65 || fwd[j].h / fwd[j].l > 1.6) {
            bad = true; break;
          }
        }
        if (bad) continue;

        const entry = fwd[0].o;
        const a = atr[i] || c[i].c * 0.02;
        const stopVal = entry - cfg.sl * a;
        const [pnl, exitType] = simExit(fwd, cfg.tp, stopVal, cfg.hold);

        const win = fwd.slice(0, cfg.hold);
        const mfe = (Math.max(...win.map(b => b.h)) - entry) / entry * 100;

        out.push({
          label: cfg.label,
          pnl,
          win: exitType === 'tp',
          mfe,
          exitType,
          ucScore:      r.ucScore ?? null,
          stageSource:  r.stageSource ?? null,
          closeAbovePct: r.closeAboveZonePct ?? r.zone?.closeAbovePct ?? null,
          orsScore:     r.orsScore ?? r.ors?.score ?? null,
          niftyRet,
        });
        nextBar[cfg.label] = i + cfg.hold + 1;
      }
    }
  }
  parentPort.postMessage(out);
  process.exit(0);
}

// ─── main thread ─────────────────────────────────────────────────────────────
const files = fs.readdirSync(DATA_DIR)
  .filter(f => f.endsWith('.csv'))
  .map(f => path.join(DATA_DIR, f));

// Load Nifty index data for bear regime gate (#8)
let niftyCandles = [];
const niftyCandidates = fs.readdirSync(DATA_DIR)
  .filter(f => /nifty.?50/i.test(f) || f.toLowerCase() === 'nifty.csv')
  .map(f => path.join(DATA_DIR, f));

if (niftyCandidates.length > 0) {
  try {
    niftyCandles = parseCSV(niftyCandidates[0]);
    console.log(`Nifty data loaded: ${niftyCandles.length} bars from ${path.basename(niftyCandidates[0])}`);
  } catch (e) {
    console.log(`Warning: Could not load Nifty data (${e.message}). Bear gate (#8) will be skipped.`);
  }
} else {
  // Try matching broader pattern
  const broader = fs.readdirSync(DATA_DIR)
    .filter(f => /^nifty/i.test(f) && f.endsWith('.csv'))
    .sort((a, b) => a.length - b.length); // prefer shorter name = likely index
  if (broader.length > 0) {
    try {
      niftyCandles = parseCSV(path.join(DATA_DIR, broader[0]));
      console.log(`Nifty data loaded: ${niftyCandles.length} bars from ${broader[0]}`);
    } catch {}
  }
  if (niftyCandles.length === 0) {
    console.log('Warning: No Nifty 50 CSV found. Bear regime gate (#8) results will be empty.');
  }
}

console.log(`Enhancement Backtest v3 — ${files.length} stocks, ${WORKERS} workers, OOS 2023+`);
console.log('Testing 8 enhancement candidates...\n');

const chunks = Array.from({ length: WORKERS }, (_, i) =>
  files.filter((_, j) => j % WORKERS === i));

const results = {};
for (const cfg of CONFIGS) results[cfg.label] = [];

let done = 0;
for (const chunk of chunks) {
  if (!chunk.length) { done++; if (done === WORKERS) finish(); continue; }
  const w = new Worker(__filename, {
    workerData: { files: chunk, ENGINE: ENGINE_DIR, niftyCandles }
  });
  w.on('message', rows => { for (const r of rows) results[r.label].push(r); });
  w.on('exit', () => { done++; if (done === WORKERS) finish(); });
}

function wilson(wins, n) {
  if (n === 0) return 0;
  const p = wins / n, z = 1.645;
  return (p + z*z/(2*n) - z * Math.sqrt((p*(1-p) + z*z/(4*n)) / n)) / (1 + z*z/n) * 100;
}

function stats(rows) {
  const n = rows.length;
  if (!n) return { n: 0, wr: 0, pf: 0, avg: 0, wilson: 0, mfe50: 0 };
  const wins = rows.filter(r => r.win).length;
  const gross_win = rows.filter(r => r.pnl > 0).reduce((s, r) => s + r.pnl, 0);
  const gross_los = rows.filter(r => r.pnl < 0).reduce((s, r) => s + Math.abs(r.pnl), 0);
  const avg = rows.reduce((s, r) => s + r.pnl, 0) / n;
  const mfes = rows.map(r => r.mfe).sort((a, b) => a - b);
  const mfe50 = mfes[Math.floor(mfes.length * 0.5)] ?? 0;
  return {
    n,
    wr:     wins / n * 100,
    pf:     gross_los > 0 ? gross_win / gross_los : wins > 0 ? 99 : 0,
    avg,
    wilson: wilson(wins, n),
    mfe50,
  };
}

function finish() {
  const lines = [];
  const W = 120;
  const sep = (c = '═') => c.repeat(W);
  const f1 = v => Number.isFinite(v) ? v.toFixed(1) : '—';
  const f2 = v => Number.isFinite(v) ? v.toFixed(2) : '—';

  const header = ` ${'Label'.padEnd(28)} ${'N'.padStart(6)} ${'dN'.padStart(7)} ${'WR%'.padStart(7)} ${'dWR'.padStart(9)} ${'Wilson'.padStart(8)} ${'PF'.padStart(6)} ${'Avg%'.padStart(7)} ${'MFE50'.padStart(7)}  Decision`;

  function decisionLabel(s, base) {
    if (s.n < 10) return 'TOO FEW';
    if (s.wilson > base.wilson + 1 && s.pf > base.pf) return 'IMPLEMENT ✓';
    if (s.wilson > base.wilson + 1 && s.pf >= base.pf * 0.98) return 'IMPLEMENT ~PF';
    if (s.wilson > base.wilson + 0.5 && s.pf > base.pf) return 'CONSIDER';
    if (s.wr > base.wr + 2 && s.wilson > base.wilson - 0.5) return 'MARGINAL';
    return 'SKIP';
  }

  function printGroup(title, labels) {
    lines.push('');
    lines.push(sep('─'));
    lines.push(` ${title}`);
    lines.push(sep('─'));
    lines.push(header);
    lines.push(sep('─'));
    const base = stats(results[labels[0]]);
    for (const lbl of labels) {
      const s = stats(results[lbl]);
      const isBase = lbl === labels[0];
      const dWR  = isBase ? '' : `${s.wr > base.wr ? '+' : ''}${(s.wr - base.wr).toFixed(1)}pp`;
      const dN   = isBase ? '' : `${s.n > base.n ? '+' : ''}${s.n - base.n}`;
      const dec  = isBase ? 'BASELINE' : decisionLabel(s, base);
      lines.push(
        ` ${lbl.padEnd(28)} ${String(s.n).padStart(6)} ${dN.padStart(7)} ` +
        `${f1(s.wr).padStart(6)}% ${dWR.padStart(9)} ` +
        `${f2(s.wilson).padStart(8)} ${f2(s.pf).padStart(6)} ` +
        `${f1(s.avg).padStart(6)}% ${f1(s.mfe50).padStart(6)}%  ${dec}`
      );
    }
  }

  lines.push(sep());
  lines.push(' ENHANCEMENT BACKTEST v3 — OOS 2023+ | NIFTY ALL1783');
  lines.push(` Generated: ${new Date().toISOString()}`);
  lines.push(' Decision: IMPLEMENT when Wilson lb >+1pp AND PF improves');
  lines.push(` Nifty data: ${niftyCandles.length > 0 ? `${niftyCandles.length} bars loaded` : 'NOT LOADED (bear gate #8 empty)'}`);
  lines.push(sep());

  printGroup('#1  VF Exit SL Tighten — fix PF=1.20 (avg winner=41% of avg loser)',
    ['VF-Base(SL5)', 'VF-SL3', 'VF-SL25', 'VF-SL3-H15', 'VF-TP5-SL3']);

  printGroup('#2  MP TP Raise — exploit MFE50=7.1% gap (current TP=4% undertakes)',
    ['MP-Base(TP4)', 'MP-TP5', 'MP-TP6', 'MP-TP7', 'MP-TP6-H20']);

  printGroup('#3  CC Micro-Exit — coil pop capture (all exits >3% have PF<1.1)',
    ['CC-Base(TP10)', 'CC-TP3-SL15-H5', 'CC-TP3-SL15-H8', 'CC-TP2-SL10-H3', 'CC-TP4-SL20-H8', 'CC-TP3-SL20-H5']);

  printGroup('#4  CC UC65 Quality Stack — UC gate + micro-exit combined',
    ['CC-UC65-Base', 'CC-UC65-TP3-SL15', 'CC-UC65-TP3-SL20', 'CC-UC70-TP3-SL15', 'CC-UC70-TP3-SL20']);

  printGroup('#5  MP Zone Proximity — tighter closeAboveZonePct gate (8→6/5/4/3%)',
    ['MP-Zone8(base)', 'MP-Zone6', 'MP-Zone5', 'MP-Zone4', 'MP-Zone3']);

  printGroup('#6  EMA UC Gate — minUC=45/50/55 (no gate currently)',
    ['EMA-Base(noUC)', 'EMA-UC45', 'EMA-UC50', 'EMA-UC55', 'EMA-UC50-TP5']);

  printGroup('#7  ORS Signal Tightening — minOrsScore 68→72/75, maxRsi2 7→5',
    ['ORS-Base(Sc68)', 'ORS-Score70', 'ORS-Score72', 'ORS-Score75', 'ORS-RSI5', 'ORS-Sc72-RSI5', 'ORS-Sc72-TP2']);

  printGroup('#8  VF Bear Regime Gate — suppress VF when Nifty 10d < threshold',
    ['VF-AllRegimes', 'VF-NoBear3', 'VF-NoBear4', 'VF-NoBear5', 'VF-SL3-NoBear4']);

  // ── Implementation summary ─────────────────────────────────────────────────
  lines.push('');
  lines.push(sep());
  lines.push(' QUICK REFERENCE — All variants vs their baseline');
  lines.push(sep());
  lines.push(` ${'Config'.padEnd(28)} ${'Base'.padEnd(24)} ${'N'.padStart(6)} ${'WR%'.padStart(7)} ${'Wilson'.padStart(8)} ${'PF'.padStart(6)} ${'dWR'.padStart(9)}  Verdict`);
  lines.push(sep('─'));

  const summaryPairs = [
    // VF SL
    ['VF-Base(SL5)',    'VF-SL3'],
    ['VF-Base(SL5)',    'VF-SL25'],
    ['VF-Base(SL5)',    'VF-SL3-H15'],
    ['VF-Base(SL5)',    'VF-TP5-SL3'],
    // MP TP
    ['MP-Base(TP4)',    'MP-TP5'],
    ['MP-Base(TP4)',    'MP-TP6'],
    ['MP-Base(TP4)',    'MP-TP7'],
    ['MP-Base(TP4)',    'MP-TP6-H20'],
    // CC Micro
    ['CC-Base(TP10)',   'CC-TP3-SL15-H5'],
    ['CC-Base(TP10)',   'CC-TP3-SL15-H8'],
    ['CC-Base(TP10)',   'CC-TP2-SL10-H3'],
    ['CC-Base(TP10)',   'CC-TP4-SL20-H8'],
    // CC UC65
    ['CC-UC65-Base',   'CC-UC65-TP3-SL15'],
    ['CC-UC65-Base',   'CC-UC70-TP3-SL15'],
    // MP Zone
    ['MP-Zone8(base)', 'MP-Zone5'],
    ['MP-Zone8(base)', 'MP-Zone3'],
    // EMA UC
    ['EMA-Base(noUC)', 'EMA-UC50'],
    ['EMA-Base(noUC)', 'EMA-UC55'],
    // ORS
    ['ORS-Base(Sc68)', 'ORS-Score72'],
    ['ORS-Base(Sc68)', 'ORS-RSI5'],
    ['ORS-Base(Sc68)', 'ORS-Sc72-RSI5'],
    // VF Bear
    ['VF-AllRegimes',  'VF-NoBear4'],
    ['VF-AllRegimes',  'VF-SL3-NoBear4'],
  ];

  for (const [baseLbl, testLbl] of summaryPairs) {
    const base = stats(results[baseLbl]);
    const s    = stats(results[testLbl]);
    const dWR  = `${s.wr > base.wr ? '+' : ''}${(s.wr - base.wr).toFixed(1)}pp`;
    const dec  = s.n < 10 ? 'TOO FEW' : decisionLabel(s, base);
    lines.push(
      ` ${testLbl.padEnd(28)} vs ${baseLbl.padEnd(24)} ` +
      `${String(s.n).padStart(6)} ${f1(s.wr).padStart(6)}% ` +
      `${f2(s.wilson).padStart(8)} ${f2(s.pf).padStart(6)} ` +
      `${dWR.padStart(9)}  ${dec}`
    );
  }

  lines.push('');
  lines.push(sep());

  const out = lines.join('\n');
  console.log(out);

  const outPath = path.join(__dirname, 'results', 'enhancement_backtest_v3.txt');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out);
  console.log(`\nSaved → ${outPath}`);
}
