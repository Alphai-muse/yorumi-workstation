// Yorumi workstation rule engine: pure logic, no DOM, no network.
// Local EMA/RSI rules — not a real AI model. Simulated trading with fake money only.
(function (root) {
  'use strict';
  function ema(values, period) {
    if (!values.length) return [];
    const k = 2 / (period + 1), out = [values[0]];
    for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
    return out;
  }
  function sma(values, period) {
    const out = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }
  function rsi(values, period) {
    period = period || 14;
    if (values.length <= period) return null;
    let gain = 0, loss = 0;
    for (let i = values.length - period; i < values.length; i++) {
      const d = values[i] - values[i - 1];
      if (d > 0) gain += d; else loss -= d;
    }
    if (loss === 0) return 100;
    const rs = (gain / period) / (loss / period);
    return 100 - 100 / (1 + rs);
  }
  // Signal capsules from EMA7/EMA25 crosses on closed candles.
  function crosses(closes) {
    const fast = ema(closes, 7), slow = ema(closes, 25), out = [];
    for (let i = 1; i < closes.length; i++) {
      if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) out.push({ i, side: 'buy' });
      else if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) out.push({ i, side: 'sell' });
    }
    return out;
  }
  // Stance from latest values. Returns dir: 1 long bias, -1 short bias, 0 flat.
  function stance(closes) {
    if (closes.length < 30) return { dir: 0, label: '先不要動', reason: 'K 線不足 30 根，先不判斷' };
    const fast = ema(closes, 7), slow = ema(closes, 25);
    const f = fast[fast.length - 1], s = slow[slow.length - 1];
    const r = rsi(closes, 14);
    const gapPct = ((f - s) / s) * 100;
    if (Math.abs(gapPct) < 0.02) return { dir: 0, label: '先不要動', reason: '短期平均價（EMA7）和長期平均價（EMA25）貼在一起（差距 ' + gapPct.toFixed(3) + '%），看不出方向', rsi: r, gapPct };
    if (f > s && r !== null && r > 72) return { dir: 0, label: '先不要動', reason: '趨勢偏向買，但 RSI（漲跌溫度計）' + r.toFixed(1) + ' 太熱，先不要追買', rsi: r, gapPct };
    if (f < s && r !== null && r < 28) return { dir: 0, label: '先不要動', reason: '趨勢偏向賣，但 RSI（漲跌溫度計）' + r.toFixed(1) + ' 太冷，先不要追賣', rsi: r, gapPct };
    if (f > s) return { dir: 1, label: '偏向買', reason: '短期平均價（EMA7）在長期平均價（EMA25）上方（+' + gapPct.toFixed(3) + '%），RSI ' + (r === null ? '—' : r.toFixed(1)), rsi: r, gapPct };
    return { dir: -1, label: '偏向賣', reason: '短期平均價（EMA7）在長期平均價（EMA25）下方（' + gapPct.toFixed(3) + '%），RSI ' + (r === null ? '—' : r.toFixed(1)), rsi: r, gapPct };
  }

  var FEE = 0.0005; // 0.05% per side, estimated
  function createPaper(initial) {
    return { initial: initial, cash: initial, pos: null, realized: 0, fees: 0, trades: 0, equityHist: [initial] };
  }
  function equity(paper, price) {
    if (!paper.pos || !price) return paper.cash;
    const p = paper.pos;
    return paper.cash + p.qty * price * p.dir - p.margin * p.dir + p.margin;
  }
  // Simpler accounting: cash holds everything; position PnL settled on close.
  function unrealized(paper, price) {
    if (!paper.pos || !price) return 0;
    return paper.pos.qty * (price - paper.pos.entry) * paper.pos.dir;
  }
  function equityNow(paper, price) { return paper.cash + unrealized(paper, price); }
  // Position records its symbol: a position must never be revalued or
  // closed at another symbol's price after a symbol switch.
  function open(paper, dir, price, fraction, sym) {
    if (paper.pos || !price || !dir) return null;
    const notional = paper.cash * (fraction || 0.2);
    const fee = notional * FEE;
    paper.cash -= fee;
    paper.fees += fee;
    paper.pos = { dir: dir, sym: sym || null, entry: price, qty: notional / price, notional: notional, feeIn: fee };
    return paper.pos;
  }
  function close(paper, price) {
    if (!paper.pos || !price) return null;
    const p = paper.pos;
    const gross = p.qty * (price - p.entry) * p.dir;
    const fee = p.qty * price * FEE;
    const net = gross - fee;
    paper.cash += net;
    paper.fees += fee;
    // realized is GROSS profit so the identity holds exactly:
    // realized + unrealized - fees = equity - initial (fees counted once).
    paper.realized += gross;
    paper.trades++;
    paper.pos = null;
    return { gross: gross, fee: fee + p.feeIn, net: net - p.feeIn };
  }
  var api = { ema: ema, sma: sma, rsi: rsi, crosses: crosses, stance: stance, createPaper: createPaper, equity: equityNow, unrealized: unrealized, open: open, close: close, FEE: FEE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WSEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
