/**
 * charts.js — Chart lifecycle manager
 *
 * Design principles:
 *   1. Charts are CREATED ONCE per slot and reused across data refreshes.
 *   2. Refreshes only call series.setData() — viewport (zoom/pan) is NEVER touched after first fit.
 *   3. Timeframe change or instrument change → destroy + recreate (fitContent on next load).
 *   4. ResizeObserver keeps each chart sized to its container automatically.
 *   5. Price / MACD / RSI sub-panels share a synchronised time scale.
 */

'use strict';

const LW = window.LightweightCharts;

// ── Theme tokens (single source of truth) ────────────────────────────────────
const T = {
  bg:      '#0d1117',
  bg2:     '#131921',
  bg3:     '#1c2333',
  bg4:     '#222d42',
  border:  '#263044',
  border2: '#3a4f72',
  text:    '#dde5f4',
  dim:     '#6b7fa0',
  green:   '#00cc7a',
  green2:  '#00f090',
  red:     '#f03050',
  red2:    '#ff5572',
  amber:   '#f0a800',
  amber2:  '#ffc840',
  cyan:    '#00b8e0',
  cyan2:   '#40d8f8',
  purple:  '#9d4edd',
  orange:  '#e07800',
  blue:    '#3b82f6',
};

window.THEME = T;

// ── Base chart options ────────────────────────────────────────────────────────
function baseOpts(overrides = {}) {
  return {
    layout:  { background: { color: T.bg2 }, textColor: T.dim },
    grid:    { vertLines: { color: T.border }, horzLines: { color: T.border } },
    crosshair: { mode: LW.CrosshairMode.Normal },
    timeScale: {
      borderColor: T.border,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 6,
      fixLeftEdge: false,
      fixRightEdge: false,
    },
    rightPriceScale: { borderColor: T.border },
    handleScroll: true,
    handleScale:  true,
    ...overrides,
  };
}

function subOpts(overrides = {}) {
  return baseOpts({
    layout: { background: { color: T.bg }, textColor: T.dim },
    grid:   { vertLines: { color: T.bg3 }, horzLines: { color: T.bg3 } },
    timeScale: {
      borderColor: T.border,
      timeVisible: false,
      rightOffset: 6,
    },
    ...overrides,
  });
}

// ── Data helpers ──────────────────────────────────────────────────────────────
function toCandles(ind) {
  if (!ind?.times?.length) return [];
  return ind.times.map((t, i) => ({
    time:  t,
    open:  ind.opens[i],
    high:  ind.highs[i],
    low:   ind.lows[i],
    close: ind.closes[i],
  }));
}

function toLine(times, vals) {
  if (!times || !vals) return [];
  const out = [];
  for (let i = 0; i < times.length; i++) {
    if (vals[i] != null) out.push({ time: times[i], value: vals[i] });
  }
  return out;
}

function toHistogram(times, vals, posColor, negColor) {
  if (!times || !vals) return [];
  const out = [];
  for (let i = 0; i < times.length; i++) {
    if (vals[i] != null) {
      out.push({ time: times[i], value: vals[i],
        color: vals[i] >= 0 ? posColor : negColor });
    }
  }
  return out;
}

// ── Tooltip element (shared, repositioned on demand) ─────────────────────────
let _tooltip = null;
function getTooltip() {
  if (!_tooltip) {
    _tooltip = document.createElement('div');
    _tooltip.id = 'chart-tooltip';
    _tooltip.style.cssText = `
      position:fixed; z-index:9999; pointer-events:none;
      background:#1c2333; border:1px solid #3a4f72; border-radius:5px;
      padding:8px 12px; font-family:'Cascadia Code','Fira Code',Consolas,monospace;
      font-size:11px; color:#dde5f4; display:none; max-width:300px;
      line-height:1.6; box-shadow:0 4px 20px rgba(0,0,0,.5);
    `;
    document.body.appendChild(_tooltip);
  }
  return _tooltip;
}

function showTooltip(x, y, html) {
  const tt = getTooltip();
  tt.innerHTML = html;
  tt.style.display = 'block';
  // Keep within viewport
  const vw = window.innerWidth, vh = window.innerHeight;
  const tw = 300, th = 120;
  const left = x + 14 + tw > vw ? x - tw - 14 : x + 14;
  const top  = y + th > vh ? y - th : y;
  tt.style.left = left + 'px';
  tt.style.top  = top  + 'px';
}

function hideTooltip() {
  const tt = getTooltip();
  tt.style.display = 'none';
}

// ── ChartInstance class ───────────────────────────────────────────────────────
class ChartInstance {
  /**
   * @param {object} cfg
   *   priceEl  {HTMLElement}  required — container for price chart
   *   macdEl   {HTMLElement}  optional — container for MACD panel
   *   rsiEl    {HTMLElement}  optional — container for RSI panel
   *   color    {string}       accent color for this instrument
   */
  constructor(cfg) {
    this.cfg    = cfg;
    this.color  = cfg.color || T.cyan;
    this.fitted = false;    // flip to true after first fitContent
    this._s     = {};       // named series map
    this._ros   = [];       // ResizeObservers to clean up

    this._buildPrice(cfg.priceEl);
    if (cfg.macdEl) this._buildMacd(cfg.macdEl);
    if (cfg.rsiEl)  this._buildRsi(cfg.rsiEl);
    this._syncTimeScales();
  }

  // ── Price panel ─────────────────────────────────────────────────────────────
  _buildPrice(el) {
    el.innerHTML = '';
    this.priceChart = LW.createChart(el, baseOpts({
      width:  el.clientWidth  || 800,
      height: el.clientHeight || 300,
    }));
    const pc = this.priceChart;
    const s  = this._s;

    // Candles
    s.candles = pc.addCandlestickSeries({
      upColor:        T.green,  downColor:        T.red,
      borderUpColor:  T.green,  borderDownColor:  T.red,
      wickUpColor:    T.green,  wickDownColor:    T.red,
    });

    // EMAs
    s.ema9 = pc.addLineSeries({
      color: T.cyan, lineWidth: 1.5, title: 'EMA9',
      priceLineVisible: false, lastValueVisible: false,
    });
    s.ema20 = pc.addLineSeries({
      color: T.orange, lineWidth: 1.5, title: 'EMA20',
      priceLineVisible: false, lastValueVisible: false,
    });
    s.ema50 = pc.addLineSeries({
      color: T.purple, lineWidth: 1, title: 'EMA50',
      priceLineVisible: false, lastValueVisible: false,
    });

    // VWAP
    s.vwap = pc.addLineSeries({
      color: T.amber, lineWidth: 1.5,
      lineStyle: LW.LineStyle.Dashed,
      title: 'VWAP', priceLineVisible: false, lastValueVisible: true,
    });

    // Bollinger Bands
    s.bbUp = pc.addLineSeries({
      color: 'rgba(59,130,246,0.40)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dotted,
      priceLineVisible: false, lastValueVisible: false,
    });
    s.bbMid = pc.addLineSeries({
      color: 'rgba(59,130,246,0.20)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dotted,
      priceLineVisible: false, lastValueVisible: false,
    });
    s.bbDn = pc.addLineSeries({
      color: 'rgba(59,130,246,0.40)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dotted,
      priceLineVisible: false, lastValueVisible: false,
    });

    // Donchian Channel
    s.dchUp = pc.addLineSeries({
      color: 'rgba(157,78,221,0.35)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false,
    });
    s.dchDn = pc.addLineSeries({
      color: 'rgba(157,78,221,0.35)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false,
    });

    // Auto-resize
    const ro = new ResizeObserver(() => {
      pc.resize(el.clientWidth, el.clientHeight);
    });
    ro.observe(el);
    this._ros.push(ro);

    // Signal hover — attach to the chart's canvas wrapper
    this._attachSignalHover(el);
  }

  // ── MACD panel ──────────────────────────────────────────────────────────────
  _buildMacd(el) {
    el.innerHTML = '';
    this.macdChart = LW.createChart(el, subOpts({
      width:  el.clientWidth  || 800,
      height: el.clientHeight || 90,
    }));
    const mc = this.macdChart;
    const s  = this._s;

    s.macdHist = mc.addHistogramSeries({
      priceFormat: { type: 'price', precision: 6, minMove: 0.000001 },
      priceLineVisible: false, lastValueVisible: false,
    });
    s.macdLine = mc.addLineSeries({
      color: T.cyan, lineWidth: 1,
      priceLineVisible: false, lastValueVisible: false,
    });
    s.macdSig = mc.addLineSeries({
      color: T.orange, lineWidth: 1,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false,
    });

    const ro = new ResizeObserver(() => {
      mc.resize(el.clientWidth, el.clientHeight);
    });
    ro.observe(el);
    this._ros.push(ro);
  }

  // ── RSI panel ────────────────────────────────────────────────────────────────
  _buildRsi(el) {
    el.innerHTML = '';
    this.rsiChart = LW.createChart(el, subOpts({
      width:  el.clientWidth  || 800,
      height: el.clientHeight || 68,
      rightPriceScale: {
        borderColor: T.border,
        autoScale:   false,
        scaleMargins: { top: 0.05, bottom: 0.05 },
      },
    }));
    const rc = this.rsiChart;
    const s  = this._s;

    s.rsi = rc.addLineSeries({
      color: T.amber2, lineWidth: 1.5,
      priceLineVisible: false, lastValueVisible: true,
    });
    s.rsiOb = rc.addLineSeries({
      color: 'rgba(240,48,80,0.35)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false,
    });
    s.rsiOs = rc.addLineSeries({
      color: 'rgba(0,204,122,0.35)', lineWidth: 1,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false,
    });

    const ro = new ResizeObserver(() => {
      rc.resize(el.clientWidth, el.clientHeight);
    });
    ro.observe(el);
    this._ros.push(ro);
  }

  // ── Sync time scales across all sub-panels ───────────────────────────────────
  _syncTimeScales() {
    const subs = [this.macdChart, this.rsiChart].filter(Boolean);
    if (!subs.length) return;

    this.priceChart.timeScale().subscribeVisibleTimeRangeChange(range => {
      if (!range || this._syncing) return;
      this._syncing = true;
      try {
        subs.forEach(c => c.timeScale().setVisibleRange(range));
      } finally {
        this._syncing = false;
      }
    });
  }

  // ── Signal hover tooltip ─────────────────────────────────────────────────────
  _attachSignalHover(el) {
    this._signals = [];  // keep current signal list

    el.addEventListener('mousemove', e => {
      if (!this._signals.length) return;

      // Find the logical time at the cursor position
      const rect  = el.getBoundingClientRect();
      const x_px  = e.clientX - rect.left;
      const logicalX = this.priceChart.timeScale().coordinateToTime(x_px);
      if (logicalX == null) { hideTooltip(); return; }

      // Find nearest signal within ~3 bar tolerance
      let best = null, bestDist = Infinity;
      for (const sg of this._signals) {
        const dist = Math.abs(sg.time - logicalX);
        if (dist < bestDist) { bestDist = dist; best = sg; }
      }

      // Convert 3 bars to seconds (rough: use average bar spacing)
      if (!this._avgBarSec && this._signals.length >= 2) {
        const ts = this._signals.map(s => s.time).sort((a,b)=>a-b);
        let sum = 0;
        for (let i = 1; i < ts.length; i++) sum += ts[i] - ts[i-1];
        this._avgBarSec = sum / (ts.length - 1);
      }
      const tol = (this._avgBarSec || 300) * 4;

      if (best && bestDist <= tol) {
        const typeColor = best.type === 'BUY' ? T.green : T.red;
        const strColor  = best.strength === 'strong' ? T.amber2 :
                          best.strength === 'medium'  ? T.cyan   : T.dim;
        showTooltip(e.clientX, e.clientY, `
          <div style="color:${typeColor};font-weight:700;margin-bottom:4px">
            ${best.type} · ${best.label}
          </div>
          <div style="color:#dde5f4;font-size:10px;margin-bottom:4px">${best.reason || ''}</div>
          <div style="display:flex;gap:12px;font-size:10px">
            <span style="color:#6b7fa0">Price</span>
            <span>${best.price}</span>
            <span style="color:${strColor}">${best.strength}</span>
          </div>
        `);
      } else {
        hideTooltip();
      }
    });

    el.addEventListener('mouseleave', () => hideTooltip());
  }

  // ── UPDATE — the only public method called on refresh ────────────────────────
  /**
   * Pushes new data into all series WITHOUT touching the viewport.
   * First call after construction will fitContent once.
   * @param {object} ind  — indicator payload from /api/signals
   */
  update(ind) {
    if (!ind?.times?.length) return;

    const T_arr = ind.times;
    const s     = this._s;
    const tl    = toLine;

    // ── Price + overlays ──────────────────────────────────────────────────────
    s.candles.setData(toCandles(ind));
    s.ema9.setData(tl(T_arr, ind.ema9));
    s.ema20.setData(tl(T_arr, ind.ema20));
    s.ema50.setData(tl(T_arr, ind.ema50));
    s.vwap.setData(tl(T_arr, ind.vwap));
    s.bbUp.setData(tl(T_arr, ind.bb_upper));
    s.bbMid.setData(tl(T_arr, ind.bb_mid));
    s.bbDn.setData(tl(T_arr, ind.bb_lower));
    s.dchUp.setData(tl(T_arr, ind.dch_upper));
    s.dchDn.setData(tl(T_arr, ind.dch_lower));

    // ── Signal markers on candles ─────────────────────────────────────────────
    const signals = ind.signals || [];
    this._signals    = signals;
    this._avgBarSec  = null;  // reset spacing cache

    const markers = signals.map(sg => ({
      time:     sg.time,
      position: sg.type === 'BUY' ? 'belowBar' : 'aboveBar',
      color:    sg.type === 'BUY' ? window.THEME.green : window.THEME.red,
      shape:    sg.type === 'BUY' ? 'arrowUp'          : 'arrowDown',
      text:     '',   // no text clutter — tooltip on hover
      size: sg.strength === 'strong' ? 2 :
            sg.strength === 'medium' ? 1.5 : 1,
    }));
    markers.sort((a, b) => a.time - b.time);
    s.candles.setMarkers(markers);

    // ── MACD ──────────────────────────────────────────────────────────────────
    if (this.macdChart) {
      s.macdHist.setData(toHistogram(T_arr, ind.macd_hist, window.THEME.green, window.THEME.red));
      s.macdLine.setData(tl(T_arr, ind.macd));
      s.macdSig.setData(tl(T_arr, ind.macd_sig));
    }

    // ── RSI ───────────────────────────────────────────────────────────────────
    if (this.rsiChart) {
      s.rsi.setData(tl(T_arr, ind.rsi));
      const t0 = T_arr[0], t1 = T_arr[T_arr.length - 1];
      s.rsiOb.setData([{ time: t0, value: 70 }, { time: t1, value: 70 }]);
      s.rsiOs.setData([{ time: t0, value: 30 }, { time: t1, value: 30 }]);
    }

    // ── Fit viewport only on first data load ──────────────────────────────────
    if (!this.fitted) {
      this.priceChart.timeScale().fitContent();
      if (this.macdChart) this.macdChart.timeScale().fitContent();
      if (this.rsiChart)  this.rsiChart.timeScale().fitContent();
      this.fitted = true;
    }
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────────
  destroy() {
    this._ros.forEach(ro => { try { ro.disconnect(); } catch(e){} });
    [this.priceChart, this.macdChart, this.rsiChart].forEach(c => {
      try { if (c) c.remove(); } catch(e){}
    });
  }
}

// ── Chart Registry ────────────────────────────────────────────────────────────
/**
 * Global store of ChartInstance objects keyed by slot ID.
 * Keeps charts alive across data refreshes.
 * Destroys and recreates only when the DOM container changes (instrument swap, TF change).
 */
const ChartRegistry = {
  _map: {},

  /**
   * Returns an existing ChartInstance if the priceEl container matches.
   * Otherwise destroys the old one and creates a new one.
   */
  get(id, priceEl, macdEl, rsiEl, color) {
    const ex = this._map[id];
    if (ex) {
      if (ex.cfg.priceEl === priceEl) {
        // Same container — just update color if needed
        if (color) ex.color = color;
        return ex;
      }
      ex.destroy();
    }
    const inst = new ChartInstance({ priceEl, macdEl: macdEl || null,
                                      rsiEl: rsiEl || null, color });
    this._map[id] = inst;
    return inst;
  },

  /** Force destroy + recreate on next get() call (e.g. TF change). */
  invalidate(id) {
    if (this._map[id]) {
      this._map[id].destroy();
      delete this._map[id];
    }
  },

  invalidateAll() {
    Object.keys(this._map).forEach(k => this.invalidate(k));
  },
};

window.ChartRegistry = ChartRegistry;
window.ChartInstance = ChartInstance;