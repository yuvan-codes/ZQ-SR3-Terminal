/**
 * app.js — All UI logic, data fetching, tab management, rendering
 * Depends on: charts.js (ChartRegistry, ChartInstance, THEME)
 */
'use strict';

// ── Constants ────────────────────────────────────────────────────────────────
const INST_COLORS = {
  FFN26:'#00c8e8', FFQ26:'#00d084', FFV26:'#a855f7',
  FFX26:'#ff9100', FFF27:'#ff3d5a', SRAU26:'#ffb020',
  'FFN26-Q26':'#00c8e8','FFQ26-V26':'#00d084',
  'FFX26-F27':'#a855f7','FFG27-J27':'#ff9100',
};

const OUT_PRODS = ['FFN26','FFQ26','FFV26','FFX26','FFF27'];
const SPR_PRODS = ['FFN26-Q26','FFQ26-V26','FFX26-F27','FFG27-J27'];
const SR3_PRODS = ['SRAU26'];
const BLOCK_HIGHLIGHT_LOTS = 100;   // tape highlight threshold

// ── App state ────────────────────────────────────────────────────────────────
const APP = {
  labels:  {},
  allInst: [],
  tabs: {
    outrights: { tf:'1M', sel:'FFN26',       data:{} },
    spreads:   { tf:'1M', sel:'FFN26-Q26',   data:{} },
    sr3:       { tf:'1M', sel:'SRAU26',      data:{} },
    ohlc:      { tf:'1M', sel:['FFN26','FFQ26','FFV26','SRAU26'] },
  },
  timers: {},
};

// ── DOM helpers ───────────────────────────────────────────────────────────────
const $  = id  => document.getElementById(id);
const $$ = sel => document.querySelectorAll(sel);
const mk = (tag, cls='', html='') => {
  const el = document.createElement(tag);
  if (cls)  el.className = cls;
  if (html) el.innerHTML = html;
  return el;
};

const fmt  = (v, d=4) => (v == null || isNaN(v)) ? '—' : (+v).toFixed(d);
const fmtS = (v, d=4) => (v == null || isNaN(v)) ? '—' : ((+v >= 0 ? '+' : '') + (+v).toFixed(d));
const tsToTime = ts  => ts ? new Date(ts * 1000).toTimeString().slice(0,8) : '—';
const sigCls   = lbl => lbl ? lbl.replace(/ /g,'-') : 'NO-DATA';

// ── Clock ─────────────────────────────────────────────────────────────────────
function tickClock() {
  const now = new Date();
  const utc = now.toUTCString().slice(17,25);
  const ct  = new Date(now - 6*3600e3).toUTCString().slice(17,25);
  const el  = $('clock');
  if (el) el.textContent = `UTC ${utc}  ·  CT ${ct}`;
}
setInterval(tickClock, 1000);
tickClock();

// ── Status indicator ──────────────────────────────────────────────────────────
function setStatus(st) {
  const dot = $('status-dot');
  const txt = $('status-text');
  if (!dot) return;
  dot.className = `status-dot ${st}`;
  if (txt) txt.textContent = st === 'live' ? 'LIVE' : st === 'loading' ? 'LOADING…' : 'ERROR';
}

// ── API fetch ─────────────────────────────────────────────────────────────────
async function api(path) {
  const r = await fetch('/api' + path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

// ── Tab switching ─────────────────────────────────────────────────────────────
$$('.tab-btn').forEach(btn => btn.addEventListener('click', () => {
  $$('.tab-btn').forEach(b => b.classList.remove('active'));
  $$('.tab-panel').forEach(p => p.classList.remove('active'));
  btn.classList.add('active');
  const tab = btn.dataset.tab;
  $(`tab-${tab}`).classList.add('active');
  scheduleRefresh(tab, 0);
}));

// ── Timeframe buttons (per panel) ─────────────────────────────────────────────
$$('.tab-panel').forEach(panel => {
  panel.querySelectorAll('.tf-btn').forEach(btn => btn.addEventListener('click', () => {
    panel.querySelectorAll('.tf-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = panel.id.replace('tab-','');
    const tf  = btn.dataset.tf;
    if (!APP.tabs[tab]) return;
    APP.tabs[tab].tf = tf;
    // Invalidate charts so next load gets fresh fitContent
    if (tab === 'outrights') ChartRegistry.invalidate('out');
    if (tab === 'spreads')   ChartRegistry.invalidate('spr');
    if (tab === 'sr3')       ChartRegistry.invalidate('sr3');
    if (tab === 'ohlc')      [0,1,2,3].forEach(i => ChartRegistry.invalidate(`ohlc-${i}`));
    scheduleRefresh(tab, 0);
  }));
});

// ── Auto-refresh scheduler ────────────────────────────────────────────────────
function scheduleRefresh(tab, delay=8000) {
  clearTimeout(APP.timers[tab]);
  APP.timers[tab] = setTimeout(async () => {
    setStatus('loading');
    try {
      await doRefresh(tab);
      setStatus('live');
    } catch(e) {
      console.error(`[${tab}]`, e);
      setStatus('error');
    }
    const activeTab = document.querySelector('.tab-btn.active')?.dataset.tab;
    if (activeTab === tab) scheduleRefresh(tab);
  }, delay);
}

async function doRefresh(tab) {
  if (tab === 'outrights') return refreshOutrights();
  if (tab === 'spreads')   return refreshSpreads();
  if (tab === 'sr3')       return refreshSR3();
  if (tab === 'ohlc')      return refreshOHLC();
}

// expose for refresh buttons in HTML
window.refreshTab = (tab) => scheduleRefresh(tab, 0);

// ══════════════════════════════════════════════════════════════════════════════
// SHARED RENDER HELPERS
// ══════════════════════════════════════════════════════════════════════════════

// ── Signal badge ──────────────────────────────────────────────────────────────
function renderBadge(el, sig) {
  if (!el) return;
  if (!sig) { el.className='sig-badge NO-DATA'; el.textContent='—'; return; }
  el.className = `sig-badge ${sigCls(sig.label)}`;
  el.textContent = `${sig.label}  ${sig.score >= 0 ? '+' : ''}${sig.score} / ${sig.max}`;
}

// ── Stat cells ────────────────────────────────────────────────────────────────
function renderStats(el, flow, sig) {
  if (!el) return;
  const vc = v => +v > 0 ? 'up' : +v < 0 ? 'down' : 'neu';
  el.innerHTML = `
    <div class="sc"><div class="sl">LAST</div>
      <div class="sv">${fmt(flow?.last_price,4)}</div></div>
    <div class="sc"><div class="sl">SCORE</div>
      <div class="sv ${vc(sig?.score)}">${sig ? (sig.score>=0?'+':'')+sig.score : '—'} / ${sig?.max||19}</div></div>
    <div class="sc"><div class="sl">OFI 30M</div>
      <div class="sv ${vc(flow?.ofi)}">${fmtS(flow?.ofi,3)}</div></div>
    <div class="sc"><div class="sl">Δ CUM</div>
      <div class="sv">${flow?.cum_delta != null ? Math.round(flow.cum_delta) : '—'}</div></div>
    <div class="sc"><div class="sl">VWAP DEV</div>
      <div class="sv ${vc(flow?.vwap_dev)}">${fmtS(flow?.vwap_dev,5)}</div></div>
    <div class="sc"><div class="sl">BID / ASK SZ</div>
      <div class="sv">${flow?.bid_sz != null ? Math.round(flow.bid_sz) : '—'} / ${flow?.ask_sz != null ? Math.round(flow.ask_sz) : '—'}</div></div>
    <div class="sc"><div class="sl">BUY VOL</div>
      <div class="sv up">${flow?.buy_vol_30 != null ? Math.round(flow.buy_vol_30) : '—'}</div></div>
    <div class="sc"><div class="sl">SELL VOL</div>
      <div class="sv down">${flow?.sell_vol_30 != null ? Math.round(flow.sell_vol_30) : '—'}</div></div>`;
}

// ── Factor breakdown ──────────────────────────────────────────────────────────
function renderBreakdown(el, bd) {
  if (!el) return;
  el.innerHTML = '';
  if (!bd) return;
  Object.entries(bd).forEach(([k, v]) => {
    const pos = v.trimStart().startsWith('+');
    const neg = v.trimStart().startsWith('-');
    const row = mk('div','bd-row');
    row.innerHTML = `<span class="bd-k">${k}</span>
      <span class="bd-v ${pos?'pos':neg?'neg':'neu'}">${v}</span>`;
    el.appendChild(row);
  });
}

// ── OFI gauge (centred bars) ──────────────────────────────────────────────────
function renderOFI(el, products, sigData) {
  if (!el) return;
  el.innerHTML = '';
  products.forEach(p => {
    const ofi = sigData[p]?.flow?.ofi ?? 0;
    const col = ofi >= 0 ? window.THEME.green : window.THEME.red;
    const pct = Math.min(Math.abs(ofi) * 100, 50);   // 50 = half of centred bar
    const lbl = APP.labels[p] || p;
    const row = mk('div','ofi-row');
    const fillStyle = ofi >= 0
      ? `left:50%;width:${pct.toFixed(1)}%;background:${col}`
      : `right:50%;width:${pct.toFixed(1)}%;background:${col}`;
    row.innerHTML = `
      <div class="ofi-lbl">${lbl}</div>
      <div class="ofi-track">
        <div class="ofi-center"></div>
        <div class="ofi-fill" style="${fillStyle}"></div>
      </div>
      <div class="ofi-val" style="color:${col}">${fmtS(ofi,3)}</div>`;
    el.appendChild(row);
  });
}

// ── Tape ──────────────────────────────────────────────────────────────────────
function renderTape(el, flow) {
  if (!el) return;
  el.innerHTML = '';
  const tape = flow?.tape ?? [];
  if (!tape.length) { el.innerHTML='<div class="empty">No trades</div>'; return; }

  const bt = flow?.block_threshold ?? Infinity;

  // Newest first — show last 150
  [...tape].reverse().slice(0, 150).forEach(t => {
    const buy   = t.side === 1;
    const large = t.vol >= BLOCK_HIGHLIGHT_LOTS;
    const block = t.vol >= bt;
    const row   = mk('div', `tape-row ${buy?'buy':'sell'}${block?' block':''}${large&&!block?' large':''}`);
    row.innerHTML = `
      <span class="tp">${fmt(t.price,4)}${block?'<span class="bm" title="Block print">◆</span>':large?'<span class="lm" title="Large lot">●</span>':''}</span>
      <span class="tv">${t.vol.toLocaleString()}</span>
      <span class="tt">${tsToTime(t.ts)}</span>`;
    el.appendChild(row);
  });
}

// ── Volume profile ────────────────────────────────────────────────────────────
function renderVP(el, flow) {
  if (!el) return;
  el.innerHTML = '';
  const vp  = flow?.vol_profile ?? [];
  const poc = flow?.poc;
  if (!vp.length) { el.innerHTML='<div class="empty">No data</div>'; return; }
  const mx = Math.max(...vp.map(r => r.buy + r.sell), 1);
  [...vp].reverse().forEach(r => {
    const bw = (r.buy  / mx * 100).toFixed(1);
    const sw = (r.sell / mx * 100).toFixed(1);
    const isPoc = Math.abs(r.price - poc) < 0.00015;
    const row   = mk('div', `vp-row${isPoc?' poc':''}`);
    row.innerHTML = `
      <div class="vp-p">${fmt(r.price,4)}</div>
      <div class="vp-bg">
        <div class="vp-b" style="width:${bw}%"></div>
        <div class="vp-s" style="width:${sw}%;margin-left:${bw}%"></div>
      </div>
      <div class="vp-tot" style="color:${isPoc?'#ffc840':'#6b7fa0'}">${Math.round(r.buy+r.sell)}</div>`;
    el.appendChild(row);
  });
}

// ── Signals list ──────────────────────────────────────────────────────────────
function renderSignals(el, signals) {
  if (!el) return;
  el.innerHTML = '';
  if (!signals?.length) { el.innerHTML='<div class="empty">No signals</div>'; return; }
  [...signals].reverse().slice(0, 40).forEach(sg => {
    const item = mk('div','sig-item');
    const tc   = sg.type==='BUY' ? window.THEME.green : window.THEME.red;
    const sc   = sg.strength==='strong' ? '#ffc840' :
                 sg.strength==='medium' ? '#00b8e0' : '#6b7fa0';
    item.innerHTML = `
      <span class="si-type" style="color:${tc};border-color:${tc}40">${sg.type}</span>
      <div class="si-body">
        <div class="si-lbl">${sg.label}</div>
        <div class="si-rsn">${sg.reason||''}</div>
      </div>
      <div class="si-meta">
        <div class="si-px">${fmt(sg.price,4)}</div>
        <div class="si-str" style="color:${sc}">${sg.strength}</div>
      </div>`;
    el.appendChild(item);
  });
}

// ── Yield curve canvas ────────────────────────────────────────────────────────
function renderCurve(curveData) {
  const canvas = $('curve-canvas');
  if (!canvas) return;
  const wrap = canvas.parentElement;
  canvas.width  = wrap.clientWidth  || 800;
  canvas.height = wrap.clientHeight || 100;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const pts = curveData.filter(d => d.price != null);
  if (pts.length < 2) return;

  const pad = { l:34, r:8, t:10, b:24 };
  const W   = canvas.width  - pad.l - pad.r;
  const H   = canvas.height - pad.t - pad.b;
  const ps  = pts.map(d => d.price);
  const mn  = Math.min(...ps), mx = Math.max(...ps), rng = mx - mn || 0.001;
  const step = W / Math.max(pts.length - 1, 1);
  const tx  = i => pad.l + i * step;
  const ty  = p => pad.t + H - ((p - mn) / rng) * H;

  // Gradient fill under curve
  const g = ctx.createLinearGradient(0, pad.t, 0, pad.t + H);
  g.addColorStop(0, 'rgba(0,184,224,0.20)');
  g.addColorStop(1, 'rgba(0,184,224,0.01)');
  ctx.beginPath();
  ctx.moveTo(tx(0), ty(ps[0]));
  pts.forEach((_, i) => { if (i > 0) ctx.lineTo(tx(i), ty(ps[i])); });
  ctx.lineTo(tx(pts.length-1), pad.t + H);
  ctx.lineTo(tx(0), pad.t + H);
  ctx.closePath();
  ctx.fillStyle = g;
  ctx.fill();

  // Curve line
  ctx.beginPath();
  ctx.strokeStyle = '#00b8e0';
  ctx.lineWidth   = 2;
  ctx.lineJoin    = 'round';
  ctx.moveTo(tx(0), ty(ps[0]));
  pts.forEach((_, i) => { if (i > 0) ctx.lineTo(tx(i), ty(ps[i])); });
  ctx.stroke();

  // Dots and labels
  pts.forEach((d, i) => {
    const x = tx(i), y = ty(d.price);
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    if (i % 2 === 0 || i === pts.length - 1) {
      ctx.fillStyle  = '#6b7fa0';
      ctx.font       = '9px monospace';
      ctx.textAlign  = 'center';
      ctx.fillText(d.label, x, canvas.height - 3);
    }
  });

  // Y axis labels
  ctx.textAlign = 'right';
  ctx.fillStyle = '#404e68';
  ctx.font = '8px monospace';
  [0, 0.5, 1].forEach(f => {
    const p = mn + rng * f;
    const y = ty(p);
    ctx.fillText(p.toFixed(4), pad.l - 3, y + 3);
  });
}

// ── Instrument selector buttons ────────────────────────────────────────────────
function renderInstBtns(containerId, products, selected, onSelect) {
  const el = $(containerId);
  if (!el) return;
  el.innerHTML = '';
  products.forEach(p => {
    const col = INST_COLORS[p] || '#fff';
    const btn = mk('button', `inst-btn${p === selected ? ' active' : ''}`);
    btn.style.setProperty('--ic', col);
    btn.textContent = APP.labels[p] || p;
    btn.addEventListener('click', () => onSelect(p));
    el.appendChild(btn);
  });
}

// ── Flow summary row (above chart) ────────────────────────────────────────────
function renderFlowSummary(el, flow, label) {
  if (!el) return;
  const vc  = v => +v > 0 ? 'up' : +v < 0 ? 'down' : 'neu';
  const div = feat => feat !== 0
    ? `<span class="${feat===1?'up':'down'}">${feat===1?'↑CONFIRM':'↓DIVERGE'}</span>`
    : '<span class="neu">—</span>';
  el.innerHTML = `
    <span class="fs-lbl">${label}</span>
    <span class="fs-chip">OFI <b class="${vc(flow?.ofi)}">${fmtS(flow?.ofi,3)}</b></span>
    <span class="fs-chip">ΔSlope <b class="${vc(flow?.delta_slope)}">${fmtS(flow?.delta_slope,2)}</b></span>
    <span class="fs-chip">Blk <b class="${vc(flow?.block_dr)}">${fmtS(flow?.block_dr,3)}</b></span>
    <span class="fs-chip">Δ ${div(flow?.divergence)}</span>
    <span class="fs-chip">VolTrend <b class="${vc(flow?.vol_trend)}">${flow?.vol_trend != null ? (flow.vol_trend > 0 ? '↑' : flow.vol_trend < 0 ? '↓' : '—') : '—'}</b></span>
    <span class="fs-chip">POC <b>${fmt(flow?.poc,4)}</b></span>`;
}

// ══════════════════════════════════════════════════════════════════════════════
// TAB: FF OUTRIGHTS
// ══════════════════════════════════════════════════════════════════════════════
async function refreshOutrights() {
  const ts = APP.tabs.outrights;
  const [sigData, curveData] = await Promise.all([
    api(`/signals?products=${OUT_PRODS.join(',')}&interval=${ts.tf}`),
    api(`/curve?interval=${ts.tf}`),
  ]);
  ts.data = sigData;

  renderCurve(curveData);
  renderOFI($('out-ofi'), OUT_PRODS, sigData);

  renderInstBtns('out-inst-btns', OUT_PRODS, ts.sel, p => {
    ts.sel = p;
    // Invalidate chart so new instrument gets fresh fit
    ChartRegistry.invalidate('out');
    renderInstBtns('out-inst-btns', OUT_PRODS, p, () => {});
    renderOutSel(p, ts.data);
  });

  renderOutSel(ts.sel, sigData);
}

function renderOutSel(prod, sigData) {
  const d   = sigData[prod];
  if (!d) return;
  const col = INST_COLORS[prod] || window.THEME.cyan;
  const ts  = APP.tabs.outrights;

  if ($('out-chart-hdr')) $('out-chart-hdr').textContent = `${APP.labels[prod]||prod}  ·  ${ts.tf}`;
  renderBadge($('out-sig-badge'), d.signal);
  renderFlowSummary($('out-flow-summary'), d.flow, APP.labels[prod]||prod);

  // Chart — reuse (preserves zoom) or create
  const inst = ChartRegistry.get('out', $('out-price'), $('out-macd'), $('out-rsi'), col);
  inst.update(d.ohlc_ind);

  renderTape($('out-tape'), d.flow);
  renderVP($('out-vp'), d.flow);
  renderStats($('out-stats'), d.flow, d.signal);
  renderSignals($('out-sigs'), d.ohlc_ind?.signals);
  renderBreakdown($('out-bd'), d.signal?.breakdown);
}

// ══════════════════════════════════════════════════════════════════════════════
// TAB: FF SPREADS
// ══════════════════════════════════════════════════════════════════════════════
async function refreshSpreads() {
  const ts = APP.tabs.spreads;
  const sigData = await api(`/signals?products=${SPR_PRODS.join(',')}&interval=${ts.tf}`);
  ts.data = sigData;

  renderOFI($('spr-ofi'), SPR_PRODS, sigData);
  renderSpreadSummary(sigData);

  renderInstBtns('spr-inst-btns', SPR_PRODS, ts.sel, p => {
    ts.sel = p;
    ChartRegistry.invalidate('spr');
    renderInstBtns('spr-inst-btns', SPR_PRODS, p, () => {});
    renderSprSel(p, ts.data);
  });

  renderSprSel(ts.sel, sigData);
}

function renderSpreadSummary(sigData) {
  const el = $('spr-summary');
  if (!el) return;
  el.innerHTML = '';
  const prices = SPR_PRODS.map(p => Math.abs(sigData[p]?.flow?.last_price ?? 0));
  const maxP   = Math.max(...prices, 0.0001);
  SPR_PRODS.forEach(p => {
    const d   = sigData[p];
    const pr  = d?.flow?.last_price ?? 0;
    const col = pr >= 0 ? window.THEME.green : window.THEME.red;
    const pct = Math.min(Math.abs(pr) / maxP * 80, 80).toFixed(1);
    const row = mk('div','spr-sum-row');
    row.innerHTML = `
      <div class="ss-name" style="color:${INST_COLORS[p]||'#fff'}">${APP.labels[p]||p}</div>
      <div class="ss-val"  style="color:${col}">${fmtS(pr*100,2)} bp</div>
      <div class="ss-bar"><div class="ss-fill" style="width:${pct}%;background:${col};${pr<0?'margin-left:auto;':''}"></div></div>
      <span class="sig-badge ${sigCls(d?.signal?.label)}" style="font-size:9px;padding:1px 7px">${d?.signal?.label||'—'}</span>`;
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => {
      APP.tabs.spreads.sel = p;
      ChartRegistry.invalidate('spr');
      renderInstBtns('spr-inst-btns', SPR_PRODS, p, () => {});
      renderSprSel(p, APP.tabs.spreads.data);
    });
    el.appendChild(row);
  });
}

function renderSprSel(prod, sigData) {
  const d   = sigData[prod];
  if (!d) return;
  const col = INST_COLORS[prod] || window.THEME.cyan;
  const ts  = APP.tabs.spreads;

  if ($('spr-chart-hdr')) $('spr-chart-hdr').textContent = `${APP.labels[prod]||prod}  ·  ${ts.tf}`;
  renderBadge($('spr-sig-badge'), d.signal);
  renderFlowSummary($('spr-flow-summary'), d.flow, APP.labels[prod]||prod);

  const inst = ChartRegistry.get('spr', $('spr-price'), $('spr-macd'), null, col);
  inst.update(d.ohlc_ind);

  renderTape($('spr-tape'), d.flow);
  renderVP($('spr-vp'), d.flow);
  renderStats($('spr-stats'), d.flow, d.signal);
  renderSignals($('spr-sigs'), d.ohlc_ind?.signals);
  renderBreakdown($('spr-bd'), d.signal?.breakdown);
}

// ══════════════════════════════════════════════════════════════════════════════
// TAB: SR3 SOFR
// ══════════════════════════════════════════════════════════════════════════════
async function refreshSR3() {
  const ts = APP.tabs.sr3;
  const sigData = await api(`/signals?products=SRAU26&interval=${ts.tf}`);
  const d = sigData['SRAU26'];
  if (!d) return;
  ts.data = sigData;

  if ($('sr3-chart-hdr')) $('sr3-chart-hdr').textContent = `SRAU26  ·  SR3 Sep26  ·  ${ts.tf}`;
  renderBadge($('sr3-sig-badge'), d.signal);
  renderFlowSummary($('sr3-flow-summary'), d.flow, 'SR3 Sep26');

  const inst = ChartRegistry.get('sr3', $('sr3-price'), $('sr3-macd'), $('sr3-rsi'), window.THEME.amber);
  inst.update(d.ohlc_ind);

  renderTape($('sr3-tape'), d.flow);
  renderVP($('sr3-vp'), d.flow);
  renderStats($('sr3-stats'), d.flow, d.signal);
  renderSignals($('sr3-sigs'), d.ohlc_ind?.signals);
  renderBreakdown($('sr3-bd'), d.signal?.breakdown);

  // Volatility panel
  const ind = d.ohlc_ind || {};
  const lv  = arr => { if(!arr) return null; for(let i=arr.length-1;i>=0;i--) if(arr[i]!=null) return arr[i]; return null; };
  const vc  = v => +v > 0 ? 'up' : +v < 0 ? 'down' : 'neu';
  const atr = lv(ind.atr);
  const rsi = lv(ind.rsi);
  const e9  = lv(ind.ema9);
  const e20 = lv(ind.ema20);
  if ($('sr3-vol')) $('sr3-vol').innerHTML = `
    <div class="sc"><div class="sl">ATR(14)</div><div class="sv">${fmt(atr,5)}</div></div>
    <div class="sc"><div class="sl">RSI(14)</div><div class="sv ${vc(rsi-50)}">${rsi?.toFixed(1)||'—'}</div></div>
    <div class="sc"><div class="sl">EMA9</div><div class="sv">${fmt(e9,4)}</div></div>
    <div class="sc"><div class="sl">EMA20</div><div class="sv">${fmt(e20,4)}</div></div>
    <div class="sc"><div class="sl">Microprice</div><div class="sv">${fmt(d.flow?.microprice,4)}</div></div>
    <div class="sc"><div class="sl">Spread</div><div class="sv">${fmt(d.flow?.spread,5)}</div></div>`;
}

// ══════════════════════════════════════════════════════════════════════════════
// TAB: OHLC 2×2 GRID
// ══════════════════════════════════════════════════════════════════════════════
function populateDropdowns() {
  for (let i = 0; i < 4; i++) {
    const sel = $(`ohlc-sel-${i}`);
    if (!sel) continue;
    sel.innerHTML = APP.allInst.map(p =>
      `<option value="${p}" ${p===APP.tabs.ohlc.sel[i]?'selected':''}>${APP.labels[p]||p} (${p})</option>`
    ).join('');
  }
}

window.ohlcCellChange = function(i) {
  const sel = $(`ohlc-sel-${i}`);
  if (!sel) return;
  APP.tabs.ohlc.sel[i] = sel.value;
  ChartRegistry.invalidate(`ohlc-${i}`);
  refreshOHLCCell(i);
};

async function refreshOHLCCell(i) {
  const prod = APP.tabs.ohlc.sel[i];
  const tf   = APP.tabs.ohlc.tf;
  const data = await api(`/signals?products=${prod}&interval=${tf}`);
  const d    = data[prod];
  const col  = INST_COLORS[prod] || window.THEME.cyan;

  const badge = $(`ohlc-badge-${i}`);
  if (badge) { badge.style.color = col; badge.textContent = APP.labels[prod]||prod; }

  const sigEl = $(`ohlc-sig-${i}`);
  if (sigEl) renderBadge(sigEl, d?.signal);

  const inst = ChartRegistry.get(
    `ohlc-${i}`,
    $(`ohlc-price-${i}`),
    $(`ohlc-macd-${i}`),
    null,
    col
  );
  if (d?.ohlc_ind) inst.update(d.ohlc_ind);
}

async function refreshOHLC() {
  const activeBtn = document.querySelector('#tab-ohlc .tf-btn.active');
  APP.tabs.ohlc.tf = activeBtn?.dataset.tf || '1M';
  await Promise.all([0, 1, 2, 3].map(i => refreshOHLCCell(i)));
}

// ══════════════════════════════════════════════════════════════════════════════
// BOOT
// ══════════════════════════════════════════════════════════════════════════════
async function boot() {
  try {
    const info = await api('/instruments');
    APP.labels  = info.labels  || {};
    APP.allInst = info.all     || [];
    populateDropdowns();
    scheduleRefresh('outrights', 0);
  } catch(e) {
    console.error('Boot failed:', e);
    setStatus('error');
  }
}

boot();