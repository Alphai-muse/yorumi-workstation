'use strict';
/* Yorumi workstation: live public market data (OKX), local rule engine,
   paper trading only. No real orders, no account connection. */
const E = window.WSEngine;
const COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'LINK'];
const state = {
  sym: COINS.includes(new URLSearchParams(location.search).get('sym')) ? new URLSearchParams(location.search).get('sym') : 'BTC',
  tf: '15m', candles: [], price: null, chg24: null,
  tickers: {}, sparks: {}, book: null, running: false,
  paper: E.createPaper(10000), stance: null, lastDir: 0, logCount: 0,
  waveOn: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
};
const $ = (id) => document.getElementById(id);
const fmt = (n, d) => n === null || n === undefined || !isFinite(n) ? '—'
  : n.toLocaleString('en-US', { minimumFractionDigits: d ?? (Math.abs(n) >= 100 ? 2 : 4), maximumFractionDigits: d ?? (Math.abs(n) >= 100 ? 2 : 4) });
const signed = (n, d) => (n > 0 ? '+' : '') + fmt(n, d);
const cls = (n) => n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
const TZ = 'Asia/Taipei';
const timeTW = (d = new Date()) => d.toLocaleTimeString('zh-TW', { hour12: false, timeZone: TZ });
const dateTimeTW = (d = new Date()) => d.toLocaleString('zh-TW', { hour12: false, timeZone: TZ });

function iconSvg(sym, size) {
  const m = (window.COIN_ICONS || {})[sym];
  if (!m) return '<span style="display:grid;place-items:center;width:' + size + 'px;height:' + size + 'px;border-radius:50%;background:#26334f;font-size:10px">' + sym[0] + '</span>';
  return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#141d31"/><path fill="' + m.c + '" transform="translate(3.6 3.6) scale(0.7)" d="' + m.p + '"/></svg>';
}

/* ---------- data (OKX public REST, no key) ---------- */
const API_BASE = new URLSearchParams(location.search).get('api') || 'https://www.okx.com/api/v5/';
async function okx(path) {
  const r = await fetch(API_BASE + path);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.code !== '0') throw new Error(j.msg || 'OKX error');
  return j.data;
}
async function loadCandles() {
  const rows = await okx('market/candles?instId=' + state.sym + '-USDT&bar=' + state.tf + '&limit=120');
  state.candles = rows.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })).reverse();
}
async function loadTicker() {
  const d = (await okx('market/ticker?instId=' + state.sym + '-USDT'))[0];
  state.price = +d.last;
  state.chg24 = (+d.last / +d.open24h - 1) * 100;
}
async function loadBook() {
  const d = (await okx('market/books?instId=' + state.sym + '-USDT&sz=10'))[0];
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
  const time = timeTW();
  const html = '<time>' + time + '</time><span class="act ' + (tone || '') + '">' + act + '</span> ' + text;
  for (const id of ['log', 'signalList']) {
    const li = document.createElement('li');
    li.innerHTML = html;
    const list = $(id);
    list.prepend(li);
    while (list.children.length > 80) list.lastChild.remove();
  }
  state.logCount++;
}

/* ---------- paper operation: the visible "AI running" ---------- */
function evaluate(source) {
  const closes = state.candles.map(c => c.c);
  if (state.price) closes[closes.length - 1] = state.price;
  const st = E.stance(closes);
  state.stance = st;
  $('stanceLine').innerHTML = 'Miru 立場：<span class="' + (st.dir > 0 ? 'up' : st.dir < 0 ? 'down' : 'flat') + '">' + st.label + '</span>';
  $('stanceSub').textContent = st.reason;
  $('aiDir').textContent = st.label;
  $('aiDir').className = st.dir > 0 ? 'up' : st.dir < 0 ? 'down' : 'flat';
  if (!state.running || !state.price) return;
  const pos = state.paper.pos;
  if (pos && st.dir !== pos.dir) {
    const r = E.close(state.paper, state.price);
    log('平倉', state.sym + ' @ ' + fmt(state.price) + '，本筆淨盈虧 <b class="' + cls(r.net) + '">' + signed(r.net, 2) + ' USDT</b>（含估算手續費 ' + fmt(r.fee, 2) + '）— ' + st.reason, cls(r.net));
  }
  if (!state.paper.pos && st.dir !== 0) {
    const p = E.open(state.paper, st.dir, state.price, 0.2);
    log(st.dir > 0 ? '紙上做多' : '紙上做空', state.sym + ' @ ' + fmt(state.price) + '，名義部位 ' + fmt(p.notional, 0) + ' USDT — ' + st.reason, st.dir > 0 ? 'up' : 'down');
  } else if (!state.paper.pos && st.dir === 0 && source === 'tick' && state.logCount % 6 === 0) {
    log('觀望', st.reason);
  }
  renderPaper();
}
function renderPaper() {
  const eq = E.equity(state.paper, state.price);
  const pnl = eq - state.paper.initial;
  const pct = pnl / state.paper.initial * 100;
  $('pnlLabel').textContent = pnl > 0 ? '淨賺' : pnl < 0 ? '淨虧' : '紙上盈虧';
  $('pnlLabel').className = 'pnl-label ' + cls(pnl);
  $('pnlBig').textContent = signed(pnl, 2);
  $('pnlBig').className = 'pnl-big ' + cls(pnl);
  $('pnlPct').textContent = signed(pct, 2) + '%';
  $('pnlPct').className = 'pnl-pct ' + cls(pnl);
  $('fundNow').textContent = fmt(eq, 2);
  $('fundNow').className = 'fund-v ' + cls(pnl);
  const p = state.paper.pos;
  $('posLine').innerHTML = p
    ? (p.dir > 0 ? '<span class="up">做多</span>' : '<span class="down">做空</span>') + ' ' + state.sym + ' @ ' + fmt(p.entry) +
      ' · 名義 ' + fmt(p.notional, 0) + ' USDT · 未實現 <b class="' + cls(E.unrealized(state.paper, state.price)) + '">' + signed(E.unrealized(state.paper, state.price), 2) + '</b>' +
      ' · 已實現 ' + signed(state.paper.realized, 2) + '（' + state.paper.trades + ' 筆平倉）'
    : state.running ? '運作中 · 目前空倉，等待訊號 · 已實現 ' + signed(state.paper.realized, 2) + ' USDT（' + state.paper.trades + ' 筆平倉）'
    : '未啟動 — 按下方按鈕開始紙上運作';
  drawSpark($('equitySpark'), state.paper.equityHist, pnl >= 0 ? '#2ee6a8' : '#ff5c8a', true);
}

/* ---------- canvases ---------- */
function fit(cv) {
  const r = cv.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
  cv.width = Math.max(50, r.width * dpr); cv.height = Math.max(50, r.height * dpr);
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: r.width, h: r.height };
}
function drawSpark(cv, data, color, fill) {
  if (!data || data.length < 2) { const { ctx, w, h } = fit(cv); ctx.clearRect(0, 0, w, h); return; }
  const { ctx, w, h } = fit(cv);
  const min = Math.min(...data), max = Math.max(...data), span = (max - min) || 1;
  const X = (i) => i / (data.length - 1) * (w - 4) + 2;
  const Y = (v) => h - 4 - (v - min) / span * (h - 8);
  ctx.clearRect(0, 0, w, h);
  if (fill) {
    ctx.beginPath(); data.forEach((v, i) => i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)));
    ctx.lineTo(X(data.length - 1), h); ctx.lineTo(X(0), h); ctx.closePath();
    ctx.fillStyle = color + '2e'; ctx.fill();
  }
  ctx.beginPath(); data.forEach((v, i) => i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)));
  ctx.strokeStyle = color; ctx.lineWidth = 1.8;
  ctx.shadowColor = color; ctx.shadowBlur = 7; ctx.stroke(); ctx.shadowBlur = 0;
  const lx = X(data.length - 1), ly = Y(data[data.length - 1]);
  ctx.fillStyle = '#eaf6ff'; ctx.beginPath(); ctx.arc(lx, ly, 2.2, 0, 7); ctx.fill();
}
function drawChart() {
  const cv = $('chart'), { ctx, w, h } = fit(cv);
  ctx.clearRect(0, 0, w, h);
  const cs = state.candles;
  if (cs.length < 2) return;
  const closes = cs.map(c => c.c);
  const ma7 = E.sma(closes, 7), ma25 = E.sma(closes, 25);
  $('ma7v').textContent = fmt(ma7[ma7.length - 1]);
  $('ma25v').textContent = fmt(ma25[ma25.length - 1]);
  const r = E.rsi(closes, 14);
  $('rsiV').textContent = 'RSI ' + (r === null ? '—' : r.toFixed(1));
  const axisW = 64, volH = h * 0.16, plotH = h - volH - 22, plotW = w - axisW;
  let hi = -Infinity, lo = Infinity, vmax = 0;
  cs.forEach(c => { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); vmax = Math.max(vmax, c.v); });
  const pad = (hi - lo) * 0.1; hi += pad; lo -= pad;
  const X = (i) => (i + 0.5) / cs.length * plotW;
  const Y = (v) => 18 + (hi - v) / (hi - lo) * (plotH - 18);
  const bw = Math.max(1.5, plotW / cs.length * 0.62);
  // dotted grid + price axis
  ctx.font = '11px system-ui'; ctx.textAlign = 'left';
  for (let g = 0; g <= 4; g++) {
    const v = lo + (hi - lo) * g / 4, y = Y(v);
    ctx.strokeStyle = 'rgba(90,110,150,.16)'; ctx.setLineDash([2, 4]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#7d8aa5'; ctx.fillText(fmt(v), plotW + 8, y + 4);
  }
  // volume
  cs.forEach((c, i) => {
    ctx.fillStyle = c.c >= c.o ? 'rgba(46,230,168,.55)' : 'rgba(255,92,138,.55)';
    const vh = vmax ? c.v / vmax * volH : 0;
    ctx.fillRect(X(i) - bw / 2, h - 22 - vh, bw, vh);
  });
  // candles
  cs.forEach((c, i) => {
    const up = c.c >= c.o, col = up ? '#2ee6a8' : '#ff5c8a';
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(X(i), Y(c.h)); ctx.lineTo(X(i), Y(c.l)); ctx.stroke();
    const y1 = Y(Math.max(c.o, c.c)), y2 = Y(Math.min(c.o, c.c));
    ctx.fillRect(X(i) - bw / 2, y1, bw, Math.max(1, y2 - y1));
  });
  // MAs
  const line = (arr, col) => {
    ctx.beginPath(); ctx.strokeStyle = col; ctx.lineWidth = 1.5; let started = false;
    arr.forEach((v, i) => { if (v === null) return; started ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)); started = true; });
    ctx.shadowColor = col; ctx.shadowBlur = 6; ctx.stroke(); ctx.shadowBlur = 0;
  };
  line(ma7, '#f5c542'); line(ma25, '#b18cff');
  // signal capsules (EMA crosses)
  ctx.font = 'bold 11px system-ui'; ctx.textAlign = 'center';
  E.crosses(closes).slice(-6).forEach(s => {
    const c = cs[s.i], buy = s.side === 'buy';
    const label = buy ? '▲ 買入' : '▼ 賣出';
    const tw = ctx.measureText(label).width + 16;
    const x = Math.min(Math.max(X(s.i), tw / 2 + 2), plotW - tw / 2 - 2);
    const y = buy ? Math.min(Y(c.l) + 14, plotH - 6) : Math.max(Y(c.h) - 26, 4);
    ctx.fillStyle = buy ? 'rgba(8,60,44,.92)' : 'rgba(80,14,40,.92)';
    ctx.strokeStyle = buy ? '#2ee6a8' : '#ff5c8a'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(x - tw / 2, y, tw, 20, 10); ctx.fill(); ctx.stroke();
    ctx.fillStyle = buy ? '#2ee6a8' : '#ff8fb0';
    ctx.fillText(label, x, y + 14);
  });
  // last price dashed line + tag
  if (state.price) {
    const y = Y(state.price);
    ctx.strokeStyle = 'rgba(46,230,168,.7)'; ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#123b2e'; ctx.shadowColor = 'rgba(46,230,168,.8)'; ctx.shadowBlur = 10;
    ctx.beginPath(); ctx.roundRect(plotW + 2, y - 10, axisW - 4, 20, 5); ctx.fill(); ctx.shadowBlur = 0;
    ctx.fillStyle = '#2ee6a8'; ctx.textAlign = 'center'; ctx.fillText(fmt(state.price), plotW + axisW / 2, y + 4);
  }
  // time axis
  ctx.fillStyle = '#7d8aa5'; ctx.textAlign = 'center';
  for (let g = 0; g < 5; g++) {
    const i = Math.floor((cs.length - 1) * g / 4);
    const d = new Date(cs[i].t);
    ctx.fillText(d.toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: TZ }), Math.min(Math.max(X(i), 22), plotW - 22), h - 6);
  }
  $('chartTime').textContent = 'UTC+8 · ' + dateTimeTW();
}

/* particle wave (own implementation, decorative, toggleable) */
let waveT = 0, waveRaf = null;
function drawWave() {
  const cv = $('wave');
  if (!state.waveOn) {
    const { ctx, w, h } = fit(cv);
    ctx.fillStyle = '#081426'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#5d6a84'; ctx.font = '12px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('展示波浪已關閉（省效能）', w / 2, h / 2);
    return;
  }
  const { ctx, w, h } = fit(cv);
  waveT += 0.016;
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#0a1a33'); grad.addColorStop(1, '#060d1d');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
  const dirBias = state.stance ? state.stance.dir : 0;
  const cols = 58, rows = 17;
  const crest = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const x = i / (cols - 1) * w;
      const base = h * 0.26 + j / rows * h * 0.64;
      const y = base + Math.sin(i * 0.34 + waveT * 1.6 + j * 0.55) * 9
              + Math.cos(i * 0.14 - waveT + j * 0.3) * 6 - dirBias * j * 0.7;
      const peak = Math.max(0, 1 - Math.abs(Math.sin(i * 0.34 + waveT * 1.6 + j * 0.55)));
      if (j === 6) crest.push([x, y]);
      const hot = peak > 0.88;
      ctx.fillStyle = hot ? 'rgba(235,248,255,.98)'
        : dirBias < 0 && j > rows - 5 ? 'rgba(255,92,138,' + (0.25 + peak * 0.65) + ')'
        : dirBias > 0 && j > rows - 5 ? 'rgba(46,230,168,' + (0.22 + peak * 0.6) + ')'
        : 'rgba(80,185,255,' + (0.16 + peak * 0.7) + ')';
      if (hot) { ctx.shadowColor = 'rgba(160,225,255,.95)'; ctx.shadowBlur = 9; }
      ctx.beginPath(); ctx.arc(x, y, hot ? 2 : 1.3, 0, 7); ctx.fill();
      if (hot) ctx.shadowBlur = 0;
    }
  }
  // glowing crest line through the middle row
  ctx.beginPath();
  crest.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.strokeStyle = dirBias < 0 ? 'rgba(255,120,165,.55)' : 'rgba(120,220,255,.55)';
  ctx.lineWidth = 1.2; ctx.shadowColor = 'rgba(90,200,255,.9)'; ctx.shadowBlur = 8;
  ctx.stroke(); ctx.shadowBlur = 0;
  // stance arrow markers
  if (dirBias !== 0) {
    ctx.font = 'bold 15px system-ui'; ctx.textAlign = 'center';
    ctx.fillStyle = dirBias > 0 ? '#2ee6a8' : '#ff5c8a';
    for (let k = 0; k < 5; k++) {
      const x = w * (0.16 + k * 0.17);
      const y = h * 0.42 + Math.sin(k * 1.7 + waveT * 2) * 12;
      ctx.beginPath(); ctx.arc(x, y, 11, 0, 7);
      ctx.fillStyle = dirBias > 0 ? 'rgba(8,60,44,.9)' : 'rgba(80,14,40,.9)'; ctx.fill();
      ctx.fillStyle = dirBias > 0 ? '#2ee6a8' : '#ff8fb0';
      ctx.fillText(dirBias > 0 ? '↗' : '↘', x, y + 5);
    }
  }
  waveRaf = requestAnimationFrame(drawWave);
}

/* ---------- render pieces ---------- */
function renderHead() {
  $('symIcon').innerHTML = iconSvg(state.sym, 22);
  $('symName').textContent = state.sym;
  $('bigPrice').textContent = fmt(state.price);
  $('chg24').textContent = state.chg24 === null ? '—' : signed(state.chg24, 2) + '%';
  $('chg24').className = 'chg ' + cls(state.chg24 || 0);
  const tag = $('waveTag');
  if (state.price) { tag.hidden = false; tag.textContent = state.sym + ' ' + fmt(state.price) + ' USDT · ' + timeTW(); }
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
    const t = state.tickers[c];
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
  if (state.paper.pos && sym !== state.sym) {
    const r = E.close(state.paper, state.price);
    log('平倉', '切換標的前平倉 ' + state.sym + '，淨盈虧 ' + signed(r.net, 2) + ' USDT', cls(r.net));
  }
  state.sym = sym;
  $('chartMsg').hidden = false; $('chartMsg').textContent = '載入 ' + sym + ' K 線中…';
  await refresh(true);
  log('切換標的', '主圖切到 ' + sym + '，Miru 重新評估');
  evaluate('switch');
}
async function refresh(full) {
  try {
    if (full) await loadCandles();
    await Promise.all([loadTicker(), loadBook()]);
    $('connState').textContent = '● 即時連線 OKX';
    $('connState').className = 'conn ok';
    $('chartMsg').hidden = true;
  } catch (e) {
    $('connState').textContent = '● 行情連線失敗：' + e.message;
    $('connState').className = 'conn err';
    if (!state.candles.length) { $('chartMsg').hidden = false; $('chartMsg').textContent = '抓不到行情（' + e.message + '），不顯示假數據，稍後自動重試'; }
  }
  renderHead(); renderBook(); drawChart(); renderPaper();
}

/* ---------- controls ---------- */
$('runBtn').addEventListener('click', () => {
  state.running = !state.running;
  const b = $('runBtn');
  b.textContent = state.running ? '⏸ 暫停運作' : '▶ 啟動 AI 紙上運作';
  b.classList.toggle('running', state.running);
  log(state.running ? '啟動' : '暫停', state.running
    ? 'Miru 開始紙上運作：每 5 秒評估 EMA7/25 + RSI，部位 20%，不實盤'
    : '已暫停評估，現有紙上部位保留不動');
  if (state.running) evaluate('start'); else renderPaper();
});
$('resetBtn').addEventListener('click', () => {
  state.paper = E.createPaper(10000);
  log('重置', '紙上資金回到 10,000 USDT，部位與已實現清空');
  renderPaper();
});
$('waveToggle').addEventListener('click', () => {
  state.waveOn = !state.waveOn;
  $('waveToggle').textContent = '波浪：' + (state.waveOn ? '開' : '關');
  $('waveToggle').setAttribute('aria-pressed', String(state.waveOn));
  if (state.waveOn) drawWave(); else { cancelAnimationFrame(waveRaf); drawWave(); }
});
$('tfGroup').addEventListener('click', async (e) => {
  const tf = e.target.dataset && e.target.dataset.tf;
  if (!tf || tf === state.tf) return;
  state.tf = tf;
  $('tfGroup').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.tf === tf));
  await refresh(true); evaluate('tf');
});
document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
  for (const v of ['terminal', 'signals', 'goal']) $('view-' + v).hidden = v !== tab.dataset.tab;
  if (tab.dataset.tab === 'terminal') { drawChart(); renderBand(); }
}));
window.addEventListener('resize', () => { drawChart(); renderBand(); renderPaper(); });

/* ---------- boot + loops ---------- */
setInterval(() => { $('clock').textContent = timeTW(); }, 1000);
(async () => {
  renderBand();
  await refresh(true);
  await loadBand(); renderBand();
  evaluate('boot');
  log('就緒', '工作站載入完成，行情來自 OKX 公開數據；按「啟動 AI 紙上運作」開始');
  if (new URLSearchParams(location.search).get('run') === '1') $('runBtn').click();
  if (state.waveOn) drawWave(); else { $('waveToggle').textContent = '波浪：關'; drawWave(); }
  setInterval(async () => {
    await refresh(false);
    if (state.running) {
      state.paper.equityHist.push(E.equity(state.paper, state.price));
      if (state.paper.equityHist.length > 240) state.paper.equityHist.shift();
      evaluate('tick');
    }
  }, 5000);
  setInterval(async () => { await refresh(true); evaluate('candle'); }, 30000);
  setInterval(async () => { await loadBand(); renderBand(); }, 30000);
})();
