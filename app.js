'use strict';
/* Yorumi workstation: live public market data (OKX), local rule engine,
   paper trading only. No real orders, no account connection.
   Decisions use closed candles only; stale data (>15s) halts evaluation. */
const E = window.WSEngine;
const COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'LINK'];
const STALE_MS = 15000;
const CANDLE_STALE_MS = 70000;
const state = {
  sym: COINS.includes(new URLSearchParams(location.search).get('sym')) ? new URLSearchParams(location.search).get('sym') : 'BTC',
  tf: '15m', candles: [], price: null, chg24: null,
  tickers: {}, sparks: {}, book: null, running: false, startedOnce: false,
  paper: E.createPaper(10000), stance: null, logCount: 0,
  gen: 0, lastOkAt: 0, stale: false, prevPrice: null,
  candlesOkAt: 0, candleStale: false, geom: null,
  waveOn: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
};
const $ = (id) => document.getElementById(id);
/* Paper record persistence (item 5): trades, benchmark anchor and reset
   trace live in this browser only; reload restores them, reset keeps trace. */
const PAPER_KEY = 'yorumi-ws-paper-v1';
function savePaper() {
  try { localStorage.setItem(PAPER_KEY, JSON.stringify(E.snapshot(state.paper))); } catch (e) { /* private mode */ }
}
try {
  const restored = E.restore(JSON.parse(localStorage.getItem(PAPER_KEY) || 'null'));
  if (restored) { state.paper = restored; state.startedOnce = restored.trades > 0 || !!restored.pos || restored.records.length > 0; }
} catch (e) { /* corrupted storage: start fresh honestly */ }
const fmt = (n, d) => {
  if (n === null || n === undefined || !isFinite(n)) return '—';
  const dec = d ?? (Math.abs(n) >= 100 ? 2 : 4);
  const v = Math.abs(n) < 0.5 * 10 ** -dec ? 0 : n; // never "-0.00"
  return v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
};
const signed = (n, d) => (n > 0 ? '+' : '') + fmt(n, d);
const cls = (n) => n > 0.004 ? 'up' : n < -0.004 ? 'down' : 'flat';
const TZ = 'Asia/Taipei';
const timeTW = (d = new Date()) => d.toLocaleTimeString('zh-TW', { hour12: false, timeZone: TZ });
const dateTimeTW = (d = new Date()) => d.toLocaleString('zh-TW', { hour12: false, timeZone: TZ });
// Closed candles only: the last candle is still forming and must not drive signals.
const closedCloses = () => state.candles.slice(0, -1).map(c => c.c);

function iconSvg(sym, size) {
  const m = (window.COIN_ICONS || {})[sym];
  if (!m) return '<span style="display:grid;place-items:center;width:' + size + 'px;height:' + size + 'px;border-radius:50%;background:#26334f;font-size:10px">' + sym[0] + '</span>';
  return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#141d31"/><path fill="' + m.c + '" transform="translate(3.6 3.6) scale(0.7)" d="' + m.p + '"/></svg>';
}

/* ---------- data (OKX public REST, no key, fixed endpoint) ---------- */
const API_BASE = 'https://www.okx.com/api/v5/';
async function okx(path) {
  // Hard 8s timeout: a hung request must fail, not freeze the stale check.
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined;
  const r = await fetch(API_BASE + path, { signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.code !== '0') throw new Error(j.msg || 'OKX error');
  return j.data;
}
// Each loader captures the current generation; responses that arrive after a
// symbol/timeframe switch are discarded instead of overwriting fresh state.
async function loadCandles(gen) {
  const rows = await okx('market/candles?instId=' + state.sym + '-USDT&bar=' + state.tf + '&limit=120');
  if (gen !== state.gen) return;
  state.candles = rows.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })).reverse();
  state.candlesOkAt = Date.now();
  setCandleStale(false);
}
async function loadTicker(gen) {
  const d = (await okx('market/ticker?instId=' + state.sym + '-USDT'))[0];
  if (gen !== state.gen) return;
  state.price = +d.last;
  state.chg24 = (+d.last / +d.open24h - 1) * 100;
}
async function loadBook(gen) {
  const d = (await okx('market/books?instId=' + state.sym + '-USDT&sz=10'))[0];
  if (gen !== state.gen) return;
  const sum = (a) => a.reduce((s, x) => s + +x[1], 0);
  const bid = sum(d.bids), ask = sum(d.asks);
  state.book = { bidPct: bid / (bid + ask) * 100, askPct: ask / (bid + ask) * 100 };
}
async function loadBand() {
  await Promise.all(COINS.map(async (c) => {
    try {
      const d = (await okx('market/ticker?instId=' + c + '-USDT'))[0];
      state.tickers[c] = { price: +d.last, chg: (+d.last / +d.open24h - 1) * 100 };
      const rows = await okx('market/candles?instId=' + c + '-USDT&bar=1H&limit=24');
      state.sparks[c] = rows.map(r => +r[4]).reverse();
    } catch (e) { /* card shows — honestly */ }
  }));
}

/* ---------- decision log ---------- */
function log(act, text, tone) {
  const html = '<time>' + timeTW() + '</time><span class="act ' + (tone || '') + '">' + act + '</span> ' + text;
  for (const id of ['log', 'signalList']) {
    const li = document.createElement('li');
    li.innerHTML = html;
    const list = $(id);
    list.prepend(li);
    while (list.children.length > 80) list.lastChild.remove();
  }
  state.logCount++;
}

/* ---------- paper operation ---------- */
function evaluate(source) {
  const st = E.stance(closedCloses());
  state.stance = st;
  $('aiDir').textContent = st.label;
  $('aiDir').className = st.dir > 0 ? 'up' : st.dir < 0 ? 'down' : 'flat';
  $('stanceReason').textContent = st.reason;
  if (!state.running || !state.price || state.stale || state.candleStale || !state.candlesOkAt) return;
  const pos = state.paper.pos;
  // A position is only ever valued/closed at its own symbol's price.
  if (pos && pos.sym !== state.sym) return;
  if (pos && st.dir !== pos.dir) {
    const r = E.close(state.paper, state.price);
    savePaper();
    log('平倉', pos.sym + ' @ ' + fmt(state.price) + '，本筆淨盈虧 <b class="' + cls(r.net) + '">' + signed(r.net, 2) + ' USDT</b>（含估算手續費 ' + fmt(r.fee, 2) + '）— ' + st.reason, cls(r.net));
  }
  if (!state.paper.pos && st.dir !== 0) {
    const p = E.open(state.paper, st.dir, state.price, 0.2, state.sym);
    savePaper();
    log(st.dir > 0 ? '模擬買入（假錢）' : '模擬賣出（假錢）', state.sym + ' @ ' + fmt(state.price) + '，名義部位 ' + fmt(p.notional, 0) + ' USDT — ' + st.reason, st.dir > 0 ? 'up' : 'down');
  } else if (!state.paper.pos && st.dir === 0 && source === 'tick' && state.logCount % 6 === 0) {
    log('先不要動', st.reason);
  }
  renderPaper();
}
function renderPaper() {
  const pos0 = state.paper.pos;
  const posPrice = pos0 && pos0.sym === state.sym ? state.price : null;
  const eq = E.equity(state.paper, posPrice);
  const pnl = eq - state.paper.initial;
  const pct = pnl / state.paper.initial * 100;
  const idle = !state.startedOnce && !state.paper.pos && state.paper.trades === 0;
  $('pnlBig').textContent = idle ? '尚未啟動' : signed(pnl, 2);
  $('pnlBig').className = 'pnl-big ' + (idle ? 'idle' : cls(pnl));
  $('pnlUnit').hidden = idle;
  $('pnlPct').hidden = idle;
  $('pnlPct').textContent = signed(pct, 2) + '%';
  $('pnlPct').className = 'pnl-pct ' + cls(pnl);
  $('fundNow').textContent = fmt(eq, 2);
  $('fundNow').className = 'fund-v ' + cls(pnl);
  const un = E.unrealized(state.paper, posPrice);
  const setBreak = (id, v) => { const el = $(id); el.textContent = signed(v, 2); el.className = 'break-v ' + cls(v); };
  setBreak('brRealized', state.paper.realized);
  setBreak('brUnrealized', un);
  setBreak('brFees', -state.paper.fees);
  setBreak('brNet', pnl);
  const p = state.paper.pos;
  $('posLine').innerHTML = p
    ? '持倉 ' + (p.dir > 0 ? '<span class="up">模擬買入</span>' : '<span class="down">模擬賣出</span>') + ' ' + p.sym + ' @ ' + fmt(p.entry) +
      '<br>名義 ' + fmt(p.notional, 0) + ' USDT · 倉位比例 ' + (eq > 0 ? (p.notional / eq * 100).toFixed(1) : '—') + '% · <span class="warn">⚠ 止損未設定 · 風險未封頂</span>' +
      '<br>' + state.paper.trades + ' 筆已平倉'
    : state.running ? '持倉：空倉，等待訊號 · ' + state.paper.trades + ' 筆已平倉'
    : state.startedOnce ? '持倉：已暫停 · 目前空倉 · ' + state.paper.trades + ' 筆已平倉'
    : '持倉：未啟動 — 按上方按鈕開始模擬交易（假錢）';
  const benchPrice = state.paper.bench && state.paper.bench.sym === state.sym ? state.price : null;
  const st5 = E.stats(state.paper, benchPrice ?? posPrice);
  const lastReset = state.paper.resets[state.paper.resets.length - 1];
  $('paperStats').innerHTML =
    '已平倉 <b>' + st5.trades + ' 筆</b> · 勝率 <b>' + (st5.winRate == null ? '—（尚無平倉）' : fmt(st5.winRate, 1) + '%') + '</b>' +
    ' · 最大回撤 <b>' + fmt(st5.maxDdPct, 2) + '%</b><br>' +
    (state.paper.bench
      ? '買入持有基準（' + state.paper.bench.sym + '，自啟動價 ' + fmt(state.paper.bench.price) + '）：' +
        (st5.benchPct == null ? '切回 ' + state.paper.bench.sym + ' 才計算' :
          '<b class="' + cls(st5.benchPct) + '">' + signed(st5.benchPct, 2) + '%</b>（全倉持有約 ' + fmt(st5.benchEquity, 0) + ' USDT）')
      : '買入持有基準：啟動模擬後以當下價格為起點計算') +
    '<br>紀錄保存在這台裝置的瀏覽器，重新整理不會消失' +
    (lastReset ? ' · 已重置 ' + state.paper.resets.length + ' 次（上次 ' + dateTimeTW(new Date(lastReset.t)) +
      '，重置前淨值 ' + fmt(lastReset.equityBefore, 0) + ' USDT、' + lastReset.trades + ' 筆平倉，紀錄保留不刪）' : ' · 尚未重置');
  // Equity curve needs enough points to mean anything; flat line otherwise.
  const hist = state.paper.equityHist;
  if (hist.length >= 10) drawSpark($('equitySpark'), hist, pnl >= 0 ? '#2ee6a8' : '#ff5c8a', true);
  else { const { ctx, w, h } = fit($('equitySpark')); ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(120,160,220,.35)'; ctx.setLineDash([3, 4]); ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(4, h / 2); ctx.lineTo(w - 4, h / 2); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#5f7194'; ctx.font = '10px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('權益曲線累積中', w / 2, h / 2 - 6); }
}

/* ---------- canvases ---------- */
// Canvas backing store is only reset when the CSS size actually changes.
function fit(cv) {
  const r = cv.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.max(50, Math.round(r.width * dpr)), bh = Math.max(50, Math.round(r.height * dpr));
  if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: r.width, h: r.height };
}
function drawSpark(cv, data, color, fill) {
  const { ctx, w, h } = fit(cv);
  ctx.clearRect(0, 0, w, h);
  if (!data || data.length < 2) return;
  const min = Math.min(...data), max = Math.max(...data), span = (max - min) || 1;
  const X = (i) => i / (data.length - 1) * (w - 4) + 2;
  const Y = (v) => h - 4 - (v - min) / span * (h - 8);
  if (fill) {
    ctx.beginPath(); data.forEach((v, i) => i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)));
    ctx.lineTo(X(data.length - 1), h); ctx.lineTo(X(0), h); ctx.closePath();
    ctx.fillStyle = color + '2e'; ctx.fill();
  }
  ctx.beginPath(); ctx.moveTo(X(0), Y(data[0]));
  for (let i = 1; i < data.length - 1; i++) {
    const mx = (X(i) + X(i + 1)) / 2, my = (Y(data[i]) + Y(data[i + 1])) / 2;
    ctx.quadraticCurveTo(X(i), Y(data[i]), mx, my);
  }
  ctx.lineTo(X(data.length - 1), Y(data[data.length - 1]));
  ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.shadowColor = color; ctx.shadowBlur = 5; ctx.stroke(); ctx.shadowBlur = 0;
  ctx.fillStyle = '#eaf6ff'; ctx.beginPath();
  ctx.arc(X(data.length - 1), Y(data[data.length - 1]), 2.2, 0, 7); ctx.fill();
}
function drawChart() {
  const cv = $('chart'), { ctx, w, h } = fit(cv);
  ctx.clearRect(0, 0, w, h);
  const all = state.candles;
  if (all.length < 2) { $('pricePulse').hidden = true; state.geom = null; updateChartTime(); return; }
  const closes = closedCloses();
  const ema7 = E.ema(closes, 7), ema25 = E.ema(closes, 25);
  $('ema7v').textContent = fmt(ema7[ema7.length - 1]);
  $('ema25v').textContent = fmt(ema25[ema25.length - 1]);
  const r = E.rsi(closes, 14);
  $('rsiV').textContent = 'RSI ' + (r === null ? '—' : r.toFixed(1));
  // Narrow screens show the latest 60 candles so each candle stays readable.
  const start = w < 640 ? Math.max(0, all.length - 60) : 0;
  const cs = all.slice(start);
  const axisW = 76, volH = h * 0.12, plotH = h - volH - 22, plotW = w - axisW;
  let hi = -Infinity, lo = Infinity, vmax = 0;
  cs.forEach(c => { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); vmax = Math.max(vmax, c.v); });
  // EMA values (and live price) must stay inside the plot, esp. on mobile.
  for (let i = start; i < closes.length; i++) {
    hi = Math.max(hi, ema7[i], ema25[i]); lo = Math.min(lo, ema7[i], ema25[i]);
  }
  if (state.price) { hi = Math.max(hi, state.price); lo = Math.min(lo, state.price); }
  const pad = (hi - lo) * 0.1; hi += pad; lo -= pad;
  const X = (i) => (i + 0.5) / cs.length * plotW;
  const Y = (v) => 18 + (hi - v) / (hi - lo) * (plotH - 18);
  const bw = Math.max(1.5, plotW / cs.length * 0.62);
  ctx.font = '11px system-ui'; ctx.textAlign = 'left';
  for (let g = 0; g <= 6; g++) {
    const v = lo + (hi - lo) * g / 6, y = Y(v);
    ctx.strokeStyle = g % 3 === 0 ? 'rgba(110,145,200,.10)' : 'rgba(110,145,200,.038)';
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke();
    if (g % 2 === 0) { ctx.fillStyle = '#8fa1c0'; ctx.fillText(fmt(v), plotW + 9, y + 3.5); }
  }
  for (let g = 0; g <= 6; g++) {
    const x = plotW * g / 6;
    ctx.strokeStyle = 'rgba(110,145,200,.028)';
    ctx.beginPath(); ctx.moveTo(x, 10); ctx.lineTo(x, plotH); ctx.stroke();
  }
  // volume, kept quiet so price stays the subject
  cs.forEach((c, i) => {
    ctx.fillStyle = c.c >= c.o ? 'rgba(46,230,168,.30)' : 'rgba(255,92,138,.30)';
    const vh = vmax ? c.v / vmax * volH : 0;
    ctx.fillRect(X(i) - bw / 2, h - 22 - vh, bw, vh);
  });
  ctx.strokeStyle = 'rgba(90,110,150,.25)';
  ctx.beginPath(); ctx.moveTo(0, h - 22 - volH); ctx.lineTo(plotW, h - 22 - volH); ctx.stroke();
  cs.forEach((c, i) => {
    const up = c.c >= c.o, col = up ? '#2ee6a8' : '#ff5c8a';
    ctx.strokeStyle = up ? 'rgba(46,230,168,.75)' : 'rgba(255,92,138,.75)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(X(i), Y(c.h)); ctx.lineTo(X(i), Y(c.l)); ctx.stroke();
    const y1 = Y(Math.max(c.o, c.c)), y2 = Y(Math.min(c.o, c.c));
    const grad = ctx.createLinearGradient(0, y1, 0, Math.max(y2, y1 + 1));
    grad.addColorStop(0, up ? '#4ff0bc' : '#ff7aa5'); grad.addColorStop(1, up ? '#17b98a' : '#e63e72');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.roundRect(X(i) - bw / 2, y1, bw, Math.max(1.2, y2 - y1), Math.min(1.6, bw / 3)); ctx.fill();
  });
  // EMA lines match the strategy exactly (closed candles).
  const line = (arr, col) => {
    ctx.beginPath(); ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.shadowColor = col; ctx.shadowBlur = 6; let started = false;
    arr.forEach((v, i) => {
      const vi = i - start;
      if (vi < 0 || vi >= cs.length) return;
      started ? ctx.lineTo(X(vi), Y(v)) : ctx.moveTo(X(vi), Y(v)); started = true;
    });
    ctx.stroke(); ctx.shadowBlur = 0;
  };
  line(ema7, '#f5c542'); line(ema25, '#b18cff');
  // Latest 3 EMA-cross markers, small triangles with labels.
  ctx.font = 'bold 10px system-ui'; ctx.textAlign = 'center';
  E.crosses(closes).slice(-3).forEach(s => {
    const vi = s.i - start;
    if (vi < 0 || vi >= cs.length) return;
    const c = cs[vi], buy = s.side === 'buy';
    const label = buy ? '▲ 買入' : '▼ 賣出';
    const tw = ctx.measureText(label).width + 12;
    const x = Math.min(Math.max(X(vi), tw / 2 + 2), plotW - tw / 2 - 2);
    const y = buy ? Math.min(Y(c.l) + 8, plotH - 18) : Math.max(Y(c.h) - 24, 4);
    ctx.fillStyle = buy ? 'rgba(8,60,44,.92)' : 'rgba(80,14,40,.92)';
    ctx.strokeStyle = buy ? '#2ee6a8' : '#ff5c8a'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(x - tw / 2, y, tw, 16, 8); ctx.fill(); ctx.stroke();
    ctx.fillStyle = buy ? '#2ee6a8' : '#ff8fb0';
    ctx.fillText(label, x, y + 12);
  });
  state.geom = { cs, start, plotW, plotH, hi, lo, h };
  if (state.price) {
    const y = Y(state.price);
    ctx.strokeStyle = state.stale ? 'rgba(133,149,181,.6)' : 'rgba(46,230,168,.55)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = state.stale ? '#232c42' : '#0e3d2d';
    ctx.strokeStyle = state.stale ? 'rgba(133,149,181,.5)' : 'rgba(46,230,168,.65)'; ctx.lineWidth = 1;
    ctx.shadowColor = state.stale ? 'transparent' : 'rgba(46,230,168,.5)'; ctx.shadowBlur = state.stale ? 0 : 8;
    ctx.beginPath(); ctx.roundRect(plotW + 2, y - 10, axisW - 4, 20, 6); ctx.fill(); ctx.stroke(); ctx.shadowBlur = 0;
    ctx.fillStyle = state.stale ? '#8595b5' : '#2ee6a8';
    ctx.textAlign = 'center'; ctx.fillText(fmt(state.price), plotW + axisW / 2, y + 4);
    // Live dot on canvas; expanding ring is a DOM element (CSS animation),
    // so the whole chart is not redrawn ~8x/s just for the pulse.
    const dx = X(cs.length - 1);
    ctx.fillStyle = state.stale ? '#8595b5' : '#2ee6a8';
    ctx.beginPath(); ctx.arc(dx, y, 3, 0, 7); ctx.fill();
    const pulse = $('pricePulse');
    pulse.hidden = state.stale;
    pulse.style.left = dx + 'px'; pulse.style.top = y + 'px';
  } else $('pricePulse').hidden = true;
  ctx.fillStyle = '#8595b5'; ctx.textAlign = 'center';
  for (let g = 0; g < 5; g++) {
    const i = Math.floor((cs.length - 1) * g / 4);
    ctx.fillText(new Date(cs[i].t).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: TZ }),
      Math.min(Math.max(X(i), 22), plotW - 22), h - 6);
  }
  updateChartTime();
}

/* Volatility wave: amplitude follows the stdev of the last 20 closed
   candle returns; bottom colour follows the current stance. */
function volatility() {
  const closes = closedCloses().slice(-21);
  if (closes.length < 3) return { factor: 0.5, sdPct: null };
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(closes[i] / closes[i - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return { factor: Math.min(1, Math.max(0.15, sd / 0.004)), sdPct: sd * 100 };
}
let waveT = 0, waveRaf = null;
function drawWave() {
  const cv = $('wave');
  if (!state.waveOn) {
    const { ctx, w, h } = fit(cv);
    ctx.fillStyle = '#081426'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#8595b5'; ctx.font = '12px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('波動圖已關閉（省效能）', w / 2, h / 2);
    return;
  }
  const { ctx, w, h } = fit(cv);
  waveT += 0.016;
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#0a1a33'); grad.addColorStop(1, '#060d1d');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
  const dirBias = state.stance ? state.stance.dir : 0;
  const vol = volatility();
  $('waveVol').textContent = '波動率 ' + (vol.sdPct === null ? '—' : vol.sdPct.toFixed(2) + '%');
  const amp = 2 + vol.factor * 7;
  const cols = 58, rows = 13, crest = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const x = i / (cols - 1) * w;
      const base = h * 0.22 + j / rows * h * 0.68;
      const y = base + Math.sin(i * 0.34 + waveT * 1.6 + j * 0.55) * amp
              + Math.cos(i * 0.14 - waveT + j * 0.3) * amp * 0.6 - dirBias * j * 0.5;
      const peak = Math.max(0, 1 - Math.abs(Math.sin(i * 0.34 + waveT * 1.6 + j * 0.55)));
      if (j === 5) crest.push([x, y]);
      ctx.fillStyle = peak > 0.9 ? 'rgba(235,248,255,.95)'
        : dirBias < 0 && j > rows - 4 ? 'rgba(255,92,138,' + (0.25 + peak * 0.6) + ')'
        : dirBias > 0 && j > rows - 4 ? 'rgba(46,230,168,' + (0.22 + peak * 0.55) + ')'
        : 'rgba(80,185,255,' + (0.16 + peak * 0.65) + ')';
      ctx.beginPath(); ctx.arc(x, y, peak > 0.9 ? 1.8 : 1.2, 0, 7); ctx.fill();
    }
  }
  ctx.beginPath();
  crest.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.strokeStyle = dirBias < 0 ? 'rgba(255,120,165,.5)' : 'rgba(120,220,255,.5)';
  ctx.lineWidth = 1.2; ctx.stroke();
  waveRaf = requestAnimationFrame(drawWave);
}

/* ---------- render pieces ---------- */
function renderHead() {
  $('symIcon').innerHTML = iconSvg(state.sym, 22);
  $('symName').textContent = state.sym;
  const bp = $('bigPrice');
  bp.textContent = fmt(state.price);
  bp.classList.toggle('stale', state.stale);
  if (state.price && state.prevPrice && state.price !== state.prevPrice) {
    bp.classList.remove('flash-up', 'flash-down');
    void bp.offsetWidth;
    bp.classList.add(state.price > state.prevPrice ? 'flash-up' : 'flash-down');
    clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => bp.classList.remove('flash-up', 'flash-down'), 300);
  }
  if (state.price) state.prevPrice = state.price;
  $('chg24').textContent = state.chg24 === null ? '—' : (state.chg24 > 0 ? '▲ ' : state.chg24 < 0 ? '▼ ' : '') + signed(state.chg24, 2) + '%';
  $('chg24').className = 'chg ' + cls(state.chg24 || 0);
  // Selected ticker card mirrors the main price exactly (same source, same tick).
  const sel = document.querySelector('.tick.selected');
  if (sel && state.price) {
    sel.querySelector('.tick-price').textContent = fmt(state.price);
    const chgEl = sel.querySelector('.tick-chg');
    chgEl.textContent = signed(state.chg24, 2) + '%';
    chgEl.className = 'tick-chg ' + cls(state.chg24 || 0);
  }
}
function renderBook() {
  if (!state.book) return;
  $('bidBar').style.width = state.book.bidPct + '%';
  $('askBar').style.width = state.book.askPct + '%';
  $('bidPct').textContent = '買盤 ' + state.book.bidPct.toFixed(0) + '%';
  $('askPct').textContent = '賣盤 ' + state.book.askPct.toFixed(0) + '%';
}
function renderBand() {
  const band = $('tickerBand');
  band.innerHTML = COINS.map(c => {
    const t = c === state.sym && state.price ? { price: state.price, chg: state.chg24 } : state.tickers[c];
    return '<button class="tick' + (c === state.sym ? ' selected' : '') + '" data-sym="' + c + '">' +
      '<span class="tick-top">' + iconSvg(c, 18) + c + '</span>' +
      '<div class="tick-price">' + (t ? fmt(t.price) : '—') + '</div>' +
      '<div class="tick-chg ' + (t ? cls(t.chg) : 'flat') + '">' + (t ? signed(t.chg, 2) + '%' : '抓不到') + '</div>' +
      '<canvas data-spark="' + c + '"></canvas></button>';
  }).join('');
  band.querySelectorAll('.tick').forEach(el => el.addEventListener('click', () => switchSym(el.dataset.sym)));
  band.querySelectorAll('canvas[data-spark]').forEach(cv => {
    const c = cv.dataset.spark, t = state.tickers[c];
    drawSpark(cv, state.sparks[c] || [], t && t.chg < 0 ? '#ff5c8a' : '#2ee6a8', true);
  });
}
async function switchSym(sym) {
  if (sym === state.sym) return;
  const pos = state.paper.pos;
  if (pos && (state.stale || !state.price || pos.sym !== state.sym)) {
    // Never carry a position into another symbol at a stale/absent price.
    log('無法切換', '持有 ' + pos.sym + ' 模擬部位（假錢）且行情逾時或未載入，先等數據恢復再切換到 ' + sym, 'down');
    return;
  }
  if (pos) {
    const r = E.close(state.paper, state.price);
    savePaper();
    log('平倉', '切換標的前平倉 ' + pos.sym + '，淨盈虧 ' + signed(r.net, 2) + ' USDT', cls(r.net));
  }
  state.sym = sym;
  state.gen++; state.price = null; state.prevPrice = null; state.candles = []; state.book = null;
  state.candlesOkAt = 0; state.candleStale = false; state.geom = null; $('pricePulse').hidden = true;
  { const m = $('chartMsg'); m.hidden = false; m.className = 'chart-msg'; m.textContent = '載入 ' + sym + ' K 線中…'; }
  renderBand();
  await refresh(true);
  log('切換標的', '主圖切到 ' + sym + '，規則引擎重新評估');
  evaluate('switch');
}
function setStale(stale, errMsg) {
  if (stale && !state.stale && state.running) log('停止評估', '行情超過 15 秒未更新，暫停模擬交易（假錢）直到數據恢復', 'down');
  state.stale = stale;
  const c = $('connState');
  if (stale) {
    c.textContent = '● 行情逾時，已停止評估' + (errMsg ? '（' + errMsg + '）' : '');
    c.className = 'conn err';
  } else {
    c.textContent = '● 即時連線 OKX';
    c.className = 'conn ok';
  }
}
function updateChartTime() {
  // Last SUCCESSFUL update, frozen while disconnected (not wall clock).
  // Stale data turns the timestamp red with 已過期 (item 3 transparency).
  const el = $('chartTime');
  const stale = state.stale || state.candleStale;
  el.textContent = (state.lastOkAt
    ? '最後更新 UTC+8 ' + timeTW(new Date(state.lastOkAt)) : '最後更新 —')
    + (stale ? ' ⚠ 已過期' : '');
  el.classList.toggle('stale-time', !!stale);
}
function setCandleStale(stale) {
  if (stale && !state.candleStale && state.running)
    log('停止評估', 'K 線超過 70 秒未更新，暫停模擬交易（假錢）直到 K 線恢復', 'down');
  state.candleStale = stale;
  const m = $('chartMsg');
  if (stale && state.candles.length) {
    m.hidden = false; m.className = 'chart-msg banner';
    m.textContent = '⚠ K 線未更新（最後成功 ' + (state.candlesOkAt ? timeTW(new Date(state.candlesOkAt)) : '—') + '），已停止評估';
  } else if (!stale && m.className.includes('banner')) {
    m.hidden = true; m.className = 'chart-msg';
  }
}
async function refresh(full) {
  const gen = state.gen;
  // Candles and ticker fail independently: a dead candle feed must not be
  // masked by a healthy ticker (old candles + "live" label = false signal).
  if (full) {
    try { await loadCandles(gen); } catch (e) {
      if (gen === state.gen && !state.candles.length) {
        const m = $('chartMsg'); m.hidden = false; m.className = 'chart-msg';
        m.textContent = '抓不到 K 線（' + e.message + '），稍後自動重試';
      }
    }
    if (gen !== state.gen) return;
    if (!state.candlesOkAt || Date.now() - state.candlesOkAt > CANDLE_STALE_MS) setCandleStale(true);
  }
  try {
    await Promise.all([loadTicker(gen), loadBook(gen)]);
    if (gen !== state.gen) return;
    state.lastOkAt = Date.now();
    setStale(false);
    if (state.candles.length && !state.candleStale) $('chartMsg').hidden = true;
  } catch (e) {
    if (gen !== state.gen) return;
    if (!state.lastOkAt || Date.now() - state.lastOkAt > STALE_MS) setStale(true, e.message);
    if (!state.candles.length) { const m = $('chartMsg'); m.hidden = false; m.className = 'chart-msg'; m.textContent = '抓不到行情（' + e.message + '），稍後自動重試'; }
  }
  // One shared price state: head, chart label and selected ticker all read
  // state.price in this same synchronous render, so they cannot diverge.
  renderHead(); renderBook(); drawChart(); renderPaper();
}

/* ---------- controls ---------- */
$('runBtn').addEventListener('click', () => {
  state.running = !state.running;
  if (state.running) {
    state.startedOnce = true;
    if (!state.paper.bench && state.price) { state.paper.bench = { sym: state.sym, price: state.price, t: Date.now() }; savePaper(); }
  }
  const b = $('runBtn');
  b.textContent = state.running ? '⏸ 暫停運作' : '▶ 啟動模擬交易（假錢）';
  b.classList.toggle('running', state.running);
  log(state.running ? '啟動' : '暫停', state.running
    ? 'Miru 規則引擎開始模擬交易（假錢）（本機規則，不是 AI 模型）：以已收盤 K 線評估 EMA7/25 + RSI，部位 20%，不實盤'
    : '已暫停評估，現有模擬部位（假錢）保留不動');
  if (state.running) evaluate('start'); else renderPaper();
});
let resetArmed = null;
$('resetBtn').addEventListener('click', () => {
  const b = $('resetBtn');
  if (!resetArmed) {
    b.textContent = '再按一次確認重置';
    b.classList.add('armed');
    resetArmed = setTimeout(() => { resetArmed = null; b.textContent = '重置'; b.classList.remove('armed'); }, 3000);
    return;
  }
  clearTimeout(resetArmed); resetArmed = null;
  b.textContent = '重置'; b.classList.remove('armed');
  const posR = state.paper.pos;
  const eqBefore = E.equity(state.paper, posR && posR.sym === state.sym ? state.price : null);
  state.paper = E.resetPaper(state.paper, Date.now(), eqBefore);
  state.startedOnce = state.running;
  if (state.running && state.price) state.paper.bench = { sym: state.sym, price: state.price, t: Date.now() };
  savePaper();
  log('重置', '模擬資金（假錢）回到 10,000 USDT；重置前淨值 ' + fmt(eqBefore, 0) + ' USDT 已留痕（共重置 ' + state.paper.resets.length + ' 次），不會被刪掉');
  renderPaper();
});
$('csvBtn').addEventListener('click', () => {
  if (!state.paper.records.length) { log('匯出', '尚無已平倉交易可匯出 — 先啟動模擬交易（假錢）'); return; }
  const blob = new Blob([E.tradesCsv(state.paper)], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'yorumi-workstation-trades.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  log('匯出', '已匯出 ' + state.paper.records.length + ' 筆逐筆交易 CSV');
});
$('waveToggle').addEventListener('click', () => {
  state.waveOn = !state.waveOn;
  $('waveToggle').textContent = '波動圖：' + (state.waveOn ? '開' : '關');
  $('waveToggle').setAttribute('aria-pressed', String(state.waveOn));
  if (state.waveOn) drawWave(); else { cancelAnimationFrame(waveRaf); drawWave(); }
});
$('tfGroup').addEventListener('click', async (e) => {
  const tf = e.target.dataset && e.target.dataset.tf;
  if (!tf || tf === state.tf) return;
  state.tf = tf; state.gen++;
  // Never label old-timeframe candles as the new timeframe.
  state.candles = []; state.candlesOkAt = 0; state.candleStale = false; state.geom = null;
  $('pricePulse').hidden = true;
  $('ema7v').textContent = '—'; $('ema25v').textContent = '—'; $('rsiV').textContent = 'RSI —';
  { const m = $('chartMsg'); m.hidden = false; m.className = 'chart-msg'; m.textContent = '載入 ' + tf + ' K 線中…'; }
  $('tfGroup').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.tf === tf));
  drawChart();
  await refresh(true); evaluate('tf');
});
document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
  for (const v of ['terminal', 'signals', 'goal']) $('view-' + v).hidden = v !== tab.dataset.tab;
  if (tab.dataset.tab === 'terminal') { drawChart(); renderBand(); renderHead(); }
}));
window.addEventListener('resize', () => { drawChart(); renderBand(); renderPaper(); });

/* ---------- crosshair (DOM overlay, no canvas redraw) ---------- */
(() => {
  const wrap = $('chartWrap');
  const hide = () => { for (const id of ['crossV', 'crossH', 'crossPrice', 'crossOhlc']) $(id).hidden = true; };
  wrap.addEventListener('pointermove', (e) => {
    const g = state.geom;
    if (!g || !g.cs.length) return hide();
    const r = wrap.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < 0 || x > g.plotW || y < 0 || y > g.h - 22) return hide();
    const i = Math.min(g.cs.length - 1, Math.max(0, Math.floor(x / g.plotW * g.cs.length)));
    const c = g.cs[i];
    const cx = (i + 0.5) / g.cs.length * g.plotW;
    const price = g.hi - (y - 18) / (g.plotH - 18) * (g.hi - g.lo);
    $('crossV').hidden = false; $('crossV').style.left = cx + 'px';
    $('crossH').hidden = false; $('crossH').style.top = y + 'px';
    const cp = $('crossPrice'); cp.hidden = false; cp.style.top = y + 'px'; cp.textContent = fmt(price);
    const chg = (c.c / c.o - 1) * 100;
    const oh = $('crossOhlc'); oh.hidden = false;
    oh.innerHTML = new Date(c.t).toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: TZ }) +
      '　開 ' + fmt(c.o) + ' 高 ' + fmt(c.h) + ' 低 ' + fmt(c.l) + ' 收 ' + fmt(c.c) +
      ' <span class="' + cls(chg) + '">' + signed(chg, 2) + '%</span>';
  });
  wrap.addEventListener('pointerleave', hide);
})();

/* ---------- boot + loops ---------- */
setInterval(() => { $('clock').textContent = timeTW(); }, 1000);
// Independent 1s watchdog: stale detection must not depend on fetch settling.
setInterval(() => {
  if (state.lastOkAt && Date.now() - state.lastOkAt > STALE_MS && !state.stale) {
    setStale(true); renderHead(); drawChart(); renderPaper();
  }
  if (state.candlesOkAt && Date.now() - state.candlesOkAt > CANDLE_STALE_MS && !state.candleStale)
    setCandleStale(true);
  updateChartTime(); // 已過期變色不依賴抓取是否完成
}, 1000);
(async () => {
  renderBand();
  await refresh(true);
  await loadBand(); renderBand(); renderHead();
  evaluate('boot');
  log('就緒', '工作站載入完成，行情來自 OKX 公開數據；按「啟動模擬交易（假錢）」開始');
  if (new URLSearchParams(location.search).get('run') === '1') $('runBtn').click();
  if (state.waveOn) drawWave(); else { $('waveToggle').textContent = '波動圖：關'; $('waveToggle').setAttribute('aria-pressed', 'false'); drawWave(); }
  setInterval(async () => {
    await refresh(false);
    if (state.lastOkAt && Date.now() - state.lastOkAt > STALE_MS) { setStale(true); renderHead(); drawChart(); }
    if (state.running && !state.stale) {
      const eqTick = E.equity(state.paper, state.price);
      state.paper.equityHist.push(eqTick);
      if (state.paper.equityHist.length > 240) state.paper.equityHist.shift();
      E.noteEquity(state.paper, eqTick);
      savePaper();
      evaluate('tick');
    }
  }, 5000);
  setInterval(async () => { await refresh(true); evaluate('candle'); }, 30000);
  setInterval(async () => { await loadBand(); renderBand(); renderHead(); }, 30000);
})();
