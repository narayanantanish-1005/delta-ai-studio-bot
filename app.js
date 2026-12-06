import {
  CORE_SYMBOL,
  CapitalAllocator,
  CandleCache,
  DEFAULT_RULES_PROMPT,
  DeltaWebClient,
  LiveMoverUniverse,
  OPEN_STATUSES,
  CLOSED_STATUSES,
  TenMinutePacerWindow,
  WebLLMRouter,
  computeDualSleevePlan,
  computeIndicators,
  normalizeSleeve,
  roundToTick,
  runLoss18Analysis,
  scoreCandidateEdge,
  tickerSpreadBps,
  toNum,
} from './engine.js';

const STORAGE_CFG_KEY = 'delta_ai_studio_cfg_v4';
const STORAGE_TRADES_KEY = 'delta_ai_studio_trades_v4';

const defaultConfig = {
  geminiKey: '',
  geminiModel: 'gemini-2.5-flash',
  deltaUrl: 'https://api.india.delta.exchange',
  deltaKey: '',
  deltaSecret: '',
  groqKey: '',
  groqModel: 'llama-3.3-70b-versatile',
  nvidiaKey: '',
  execMode: 'paper', // 'paper' | 'live'
  paperEquity: 1000,
  totalPct: 75,
  scalpPct: 50,
  swingPct: 25,
  maxScalpLev: 25,
  maxSwingLev: 30,
  loss18Trigger: -18,
  swingTpRoe: 200,
  minTrades10m: 2,
  minScalpRoe: 10,
  rememberLocal: false,
};

let cfg = loadConfig();
let trades = loadTrades();
let running = false;
let loopTimer = null;
let moverTab = 'all';
let liveWalletUsd = 0;
let liveWalletInr = 0;
let lastAiCallMs = 0;
let cycle = 0;
const symbolCooldownUntil = new Map();

let delta = buildDelta();
let router = buildRouter();
let universe = new LiveMoverUniverse(delta);
let cache = new CandleCache(delta);
let pacer = buildPacer();
let allocator = buildAllocator();
let indMap = new Map();

// ---------------------------------------------------------------------------
// Config & State Persistence (Browser-Only, Zero Third-Party Storage)
// ---------------------------------------------------------------------------
function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_CFG_KEY) || sessionStorage.getItem(STORAGE_CFG_KEY);
    if (raw) return { ...defaultConfig, ...JSON.parse(raw) };
  } catch (_) {}
  return { ...defaultConfig };
}

function saveConfig() {
  try {
    localStorage.removeItem(STORAGE_CFG_KEY);
    sessionStorage.removeItem(STORAGE_CFG_KEY);
    const target = cfg.rememberLocal ? localStorage : sessionStorage;
    target.setItem(STORAGE_CFG_KEY, JSON.stringify(cfg));
  } catch (_) {}
}

function loadTrades() {
  try {
    const raw = localStorage.getItem(STORAGE_TRADES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function saveTrades() {
  try {
    const openT = trades.filter((t) => OPEN_STATUSES.has(t.Status));
    const closedT = trades.filter((t) => CLOSED_STATUSES.has(t.Status)).slice(-200);
    localStorage.setItem(STORAGE_TRADES_KEY, JSON.stringify([...closedT, ...openT]));
  } catch (_) {}
}

function buildDelta() {
  return new DeltaWebClient({
    baseUrl: cfg.deltaUrl,
    apiKey: cfg.deltaKey,
    apiSecret: cfg.deltaSecret,
  });
}

function buildRouter() {
  const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);
  return new WebLLMRouter({
    geminiKey: cfg.geminiKey,
    geminiModel: cfg.geminiModel,
    groqKey: cfg.groqKey,
    groqModel: cfg.groqModel,
    nvidiaKey: cfg.nvidiaKey,
    localProxyBase: isLocal ? window.location.origin : '',
  });
}

function buildPacer() {
  return new TenMinutePacerWindow({
    targetPct: cfg.minScalpRoe,
    windowMin: 10,
    minTrades: cfg.minTrades10m,
    action: 'selective',
  });
}

function buildAllocator() {
  return new CapitalAllocator({
    totalFraction: cfg.totalPct / 100,
    scalpFraction: cfg.scalpPct / 100,
    swingFraction: cfg.swingPct / 100,
    maxScalpPositions: 3,
    maxSwingPositions: 1,
  });
}

function logTerm(msg, tone = 'info') {
  const el = document.getElementById('terminal-log');
  if (!el) return;
  const ts = new Date().toLocaleTimeString('en-IN', { hour12: false });
  const row = document.createElement('div');
  row.className = `log-line log-${tone}`;
  row.innerHTML = `<span class="log-ts">[${ts}]</span>${escapeHtml(msg)}`;
  el.appendChild(row);
  while (el.children.length > 180) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// UI Rendering
// ---------------------------------------------------------------------------
function getAvailPool() {
  return cfg.execMode === 'live' ? liveWalletUsd : toNum(cfg.paperEquity, 1000);
}

function refreshHeaderStatus() {
  const dotG = document.getElementById('dot-gemini');
  const lblG = document.getElementById('lbl-gemini');
  if (cfg.geminiKey) {
    dotG.className = 'dot ok';
    lblG.textContent = `Gemini: ${cfg.geminiModel}`;
  } else if (cfg.groqKey) {
    dotG.className = 'dot warn';
    lblG.textContent = 'AI: Groq Only';
  } else {
    dotG.className = 'dot err';
    lblG.textContent = 'Gemini: Connect Key';
  }

  const dotD = document.getElementById('dot-delta');
  const lblD = document.getElementById('lbl-delta');
  if (cfg.execMode === 'live' && cfg.deltaKey && cfg.deltaSecret) {
    dotD.className = liveWalletUsd > 0 ? 'dot ok' : 'dot warn';
    lblD.textContent = liveWalletUsd > 0 ? `Delta Live: $${liveWalletUsd.toFixed(2)}` : 'Delta: Live Keys Set';
  } else {
    dotD.className = 'dot warn';
    lblD.textContent = 'Delta: Paper Mode';
  }

  document.getElementById('btn-mode-paper').classList.toggle('active', cfg.execMode === 'paper');
  document.getElementById('btn-mode-live').classList.toggle('active', cfg.execMode === 'live');
  document.getElementById('connect-banner').classList.toggle('hidden', router.hasAnyProvider());

  const btnAct = document.getElementById('btn-toggle-bot');
  btnAct.textContent = running ? 'STOP BOT' : 'ACTIVATE BOT';
  btnAct.classList.toggle('running', running);

  const hasOpen = trades.some((t) => OPEN_STATUSES.has(t.Status));
  document.getElementById('btn-flatten-all').classList.toggle('hidden', !hasOpen);
}

function renderDashboard() {
  const avail = getAvailPool();
  const snap = allocator.snapshot(trades, universe.specs, avail);
  const pw = pacer.update(trades, indMap, universe.specs, universe.tickers, avail);

  // KPI Equity & Allocation
  document.getElementById('kpi-equity').textContent = `$${avail.toFixed(2)}`;
  document.getElementById('kpi-equity-sub').textContent = `${cfg.totalPct}% Active ($${snap.totalCap.toFixed(2)}) • ${100 - cfg.totalPct}% Reserve ($${(avail - snap.totalCap).toFixed(2)})`;

  // KPI Pacer
  const mins = String(Math.floor(pw.remaining / 60)).padStart(2, '0');
  const secs = String(pw.remaining % 60).padStart(2, '0');
  document.getElementById('kpi-pacer').textContent = `${pw.tradesOpened}/${pw.minTrades} Trades • ${pw.pct >= 0 ? '+' : ''}${pw.pct.toFixed(2)}%`;
  const pMode = document.getElementById('kpi-pacer-mode');
  pMode.textContent = pw.turboMode ? 'TURBO HUNT' : (pw.hit ? 'TARGET HIT' : 'SELECTIVE');
  pMode.className = `tag ${pw.turboMode ? 'tag-turbo' : 'tag-ok'}`;
  document.getElementById('kpi-pacer-timer').textContent = `${mins}:${secs} left`;

  // KPI Session PnL
  const closed = trades.filter((t) => CLOSED_STATUSES.has(t.Status));
  const netPnl = closed.reduce((s, t) => s + toNum(t.Net_PnL, 0), 0);
  const wins = closed.filter((t) => toNum(t.Net_PnL, 0) > 0).length;
  const losses = closed.filter((t) => toNum(t.Net_PnL, 0) < 0).length;
  const wr = closed.length ? ((wins / closed.length) * 100).toFixed(1) : '0.0';
  const pnlEl = document.getElementById('kpi-pnl');
  pnlEl.textContent = `${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(4)}`;
  pnlEl.className = `kpi-value mono ${netPnl >= 0 ? 'pos' : 'neg'}`;
  document.getElementById('kpi-winrate').textContent = `${wins}W / ${losses}L (${wr}% Win Rate)`;

  // KPI Universe
  document.getElementById('kpi-universe').textContent = `${universe.symbols.length} Pairs Live`;
  document.getElementById('kpi-bot-state').textContent = `${running ? 'RUNNING (Cycle #' + cycle + ')' : 'IDLE'} • ${cfg.execMode.toUpperCase()} • Binance @rules`;

  // Allocation Bar
  document.getElementById('alloc-summary').textContent = `Used: $${snap.totalUsed.toFixed(2)} / $${snap.totalCap.toFixed(2)}`;
  document.getElementById('lbl-scalp-used').textContent = `$${snap.usedScalp.toFixed(0)}`;
  document.getElementById('lbl-scalp-cap').textContent = `$${snap.scalpCap.toFixed(0)}`;
  document.getElementById('lbl-swing-used').textContent = `$${snap.usedSwing.toFixed(0)}`;
  document.getElementById('lbl-swing-cap').textContent = `$${snap.swingCap.toFixed(0)}`;
  document.getElementById('lbl-reserve-cap').textContent = `$${Math.max(0, avail - snap.totalCap).toFixed(0)}`;

  renderOpenPositions();
  renderMoversTable();
  renderClosedTrades();
  refreshHeaderStatus();
}

function renderOpenPositions() {
  const openT = trades.filter((t) => OPEN_STATUSES.has(t.Status));
  document.getElementById('open-pos-count').textContent = `${openT.length} Open`;
  const tbody = document.getElementById('open-positions-body');
  if (!openT.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No open positions.</td></tr>';
    return;
  }

  tbody.innerHTML = openT.map((tr) => {
    const sym = String(tr.Symbol).toUpperCase();
    const px = indMap.get(sym)?.px || toNum(universe.tickers.get(sym)?.mark_price, tr.Entry);
    const sp = universe.specs.get(sym) || { contract_value: 0.001, taker_fee: 0.0005 };
    const move = tr.Side === 'LONG' ? (px - tr.Entry) : (tr.Entry - px);
    const unreal = move * tr.Contracts * sp.contract_value - tr.Entry * tr.Contracts * sp.contract_value * sp.taker_fee * 2 * 1.18;
    const margin = CapitalAllocator.tradeMarginUsd(tr, universe.specs);
    const roe = (unreal / Math.max(margin, 1e-6)) * 100;
    const cls = roe >= 0 ? 'pos' : 'neg';
    return `
      <tr>
        <td><strong>${escapeHtml(sym)}</strong><br><span class="tag tag-sleeve">${escapeHtml(tr.Sleeve)}</span></td>
        <td><span class="tag ${tr.Side === 'LONG' ? 'tag-long' : 'tag-short'}">${tr.Side}</span> x${tr.Contracts} @${tr.Leverage}x<br><span class="muted-sm">Margin $${margin.toFixed(2)} | DCA ${tr._dca_count || 0}</span></td>
        <td class="mono">${tr.Entry}<br><span class="muted-sm">Mark: ${px}</span></td>
        <td class="mono">SL ${tr.Stop_Loss}<br>TP ${tr.Take_Profit}</td>
        <td class="mono ${cls}">${roe >= 0 ? '+' : ''}${roe.toFixed(1)}%<br>${unreal >= 0 ? '+' : ''}$${unreal.toFixed(4)}</td>
        <td><button type="button" class="btn btn-xs btn-danger" data-close-sym="${escapeHtml(sym)}">Close</button></td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-close-sym]').forEach((btn) => {
    btn.addEventListener('click', () => manualCloseSymbol(btn.dataset.closeSym));
  });
}

function renderMoversTable() {
  const tbody = document.getElementById('movers-body');
  let list = universe.symbols;
  if (moverTab === 'gainers') list = universe.gainers;
  else if (moverTab === 'losers') list = universe.losers;
  else if (moverTab === 'btc') list = [CORE_SYMBOL];

  if (!list.length || universe.tickers.size === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">Loading live Delta Exchange pairs...</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((sym) => {
    const t = universe.tickers.get(sym) || {};
    const sp = universe.specs.get(sym) || {};
    const chg = toNum(t.mark_change_24h, 0);
    const turn = toNum(t.turnover_usd, 0);
    const spr = tickerSpreadBps(t);
    const tag = universe.moverTags.get(sym) || 'MOVER';
    return `
      <tr>
        <td><span class="badge-chip">${escapeHtml(tag)}</span></td>
        <td><strong>${escapeHtml(sym)}</strong></td>
        <td class="mono">${toNum(t.mark_price, 0)}</td>
        <td class="mono ${chg >= 0 ? 'pos' : 'neg'}">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</td>
        <td class="mono">$${Math.round(turn).toLocaleString()}</td>
        <td class="mono">${spr === null ? '-' : `${spr} bps`}</td>
        <td class="mono">${sp.max_leverage || '-'}x</td>
      </tr>
    `;
  }).join('');
}

function renderClosedTrades() {
  const tbody = document.getElementById('closed-trades-body');
  const closed = trades.filter((t) => CLOSED_STATUSES.has(t.Status)).slice(-30).reverse();
  if (!closed.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No closed trades yet.</td></tr>';
    return;
  }
  tbody.innerHTML = closed.map((tr) => {
    const net = toNum(tr.Net_PnL, 0);
    const roe = toNum(tr.ROE_Pct, 0);
    return `
      <tr>
        <td class="mono">${escapeHtml(String(tr.Time_IST || '').slice(11))}</td>
        <td><strong>${escapeHtml(tr.Symbol)}</strong></td>
        <td><span class="tag tag-sleeve">${escapeHtml(tr.Sleeve)}</span></td>
        <td><span class="tag ${tr.Side === 'LONG' ? 'tag-long' : 'tag-short'}">${escapeHtml(tr.Side)}</span></td>
        <td class="mono ${roe >= 0 ? 'pos' : 'neg'}">${roe >= 0 ? '+' : ''}${roe.toFixed(1)}%</td>
        <td class="mono ${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : ''}$${net.toFixed(4)}</td>
        <td>${escapeHtml(tr.Exit_Reason || '')}</td>
      </tr>
    `;
  }).join('');
}

// ---------------------------------------------------------------------------
// Autonomous Bot Loop (v4.0 Engine)
// ---------------------------------------------------------------------------
async function executeCloseTrade(tr, px, reasonTag) {
  const sym = String(tr.Symbol).toUpperCase();
  const sp = universe.specs.get(sym) || { product_id: 0, contract_value: 0.001, taker_fee: 0.0005, maker_fee: 0.0002 };
  const closeSide = tr.Side === 'LONG' ? 'sell' : 'buy';
  const margin = CapitalAllocator.tradeMarginUsd(tr, universe.specs);
  const initRisk = toNum(tr._init_stop_dist, Math.abs(tr.Entry - tr.Stop_Loss) || 1e-6);

  if (tr.Status === 'DRY_RUN_OPEN' || cfg.execMode === 'paper') {
    const exitPx = px * (tr.Side === 'LONG' ? (1 - 0.0003) : (1 + 0.0003));
    const gross = (tr.Side === 'LONG' ? (exitPx - tr.Entry) : (tr.Entry - exitPx)) * tr.Contracts * sp.contract_value;
    const fees = tr.Contracts * sp.contract_value * (tr.Entry * sp.taker_fee + exitPx * sp.taker_fee) * 1.18;
    const net = gross - fees;
    const roe = (net / Math.max(margin, 1e-6)) * 100;
    const rFin = (tr.Side === 'LONG' ? (exitPx - tr.Entry) : (tr.Entry - exitPx)) / Math.max(initRisk, 1e-6);
    tr.Exit_Price = Number(exitPx.toFixed(6));
    tr.Gross_PnL = Number(gross.toFixed(4));
    tr.Fees_Funding = Number(fees.toFixed(4));
    tr.Net_PnL = Number(net.toFixed(4));
    tr.ROE_Pct = Number(roe.toFixed(2));
    tr.R_Multiple = Number(rFin.toFixed(2));
    tr.Status = 'DRY_RUN_CLOSED';
    tr.Exit_Reason = reasonTag;
    tr._closed_ts = Date.now() / 1000;
    if (net < 0) symbolCooldownUntil.set(sym, Date.now() + 180000);
    logTerm(`[CLOSED | ${reasonTag}] ${tr.Side} ${sym} | Net=$${net.toFixed(4)} (${roe >= 0 ? '+' : ''}${roe.toFixed(1)}% ROE)`, net >= 0 ? 'ok' : 'warn');
  } else {
    await delta.cancelProductOrders(sp.product_id);
    await delta.placeMarketOrder(sp.product_id, closeSide, tr.Contracts, true);
    tr.Status = 'CLOSED';
    tr.Exit_Price = px;
    tr.Exit_Reason = reasonTag;
    tr._closed_ts = Date.now() / 1000;
    logTerm(`[LIVE CLOSE SENT | ${reasonTag}] ${tr.Side} ${sym} x${tr.Contracts}`, 'warn');
  }
  saveTrades();
}

async function executeDcaAdd(tr, px, sp) {
  const sym = String(tr.Symbol).toUpperCase();
  const addQty = Math.max(1, Math.round(tr.Contracts * 0.5));
  const openSide = tr.Side === 'LONG' ? 'buy' : 'sell';
  const closeSide = tr.Side === 'LONG' ? 'sell' : 'buy';
  const sleeve = normalizeSleeve(tr.Sleeve);
  const newQty = tr.Contracts + addQty;
  const newEntry = (tr.Entry * tr.Contracts + px * addQty) / newQty;
  const addMargin = (px * addQty * sp.contract_value) / Math.max(1, tr.Leverage);
  const slMove = newEntry * (0.15 / tr.Leverage);
  const tpMove = newEntry * ((sleeve === 'SWING_4H' ? 1.0 : 0.12) / tr.Leverage);
  const newSl = roundToTick(tr.Side === 'LONG' ? newEntry - slMove : newEntry + slMove, sp.tick_size);
  const newTp = roundToTick(tr.Side === 'LONG' ? newEntry + tpMove : newEntry - tpMove, sp.tick_size, tr.Side === 'LONG' ? 'up' : 'down');

  if (cfg.execMode === 'live' && tr.Status === 'OPEN') {
    await delta.placeMarketOrder(sp.product_id, openSide, addQty);
    await delta.cancelProductOrders(sp.product_id);
    const slRes = await delta.placeReduceOnlyStopLoss(sp.product_id, closeSide, newQty, newSl);
    const tpRes = await delta.placeReduceOnlyTakeProfit(sp.product_id, closeSide, newQty, newTp);
    tr.SL_ID = slRes?.result?.id || tr.SL_ID;
    tr.TP_ID = tpRes?.result?.id || tr.TP_ID;
  }

  tr.Contracts = newQty;
  tr.Entry = Number(newEntry.toFixed(6));
  tr.Margin_USD = Number((CapitalAllocator.tradeMarginUsd(tr, universe.specs) + addMargin).toFixed(4));
  tr._dca_count = (tr._dca_count || 0) + 1;
  tr.Stop_Loss = newSl;
  tr.Take_Profit = newTp;
  tr._init_stop_dist = Math.abs(newEntry - newSl);
  logTerm(`[DCA EXECUTED] ${tr.Side} ${sym} +${addQty} (Total ${newQty}) | NewAvg=${tr.Entry} | SL=${newSl} TP=${newTp}`, 'warn');
  saveTrades();
}

async function manageOpenTradesStep(availPool) {
  const openT = trades.filter((t) => OPEN_STATUSES.has(t.Status));
  for (const tr of openT) {
    const sym = String(tr.Symbol).toUpperCase();
    const sp = universe.specs.get(sym);
    if (!sp) continue;
    const ind = indMap.get(sym);
    const px = ind?.px || toNum(universe.tickers.get(sym)?.mark_price, 0);
    if (!px) continue;

    const sleeve = normalizeSleeve(tr.Sleeve);
    const move = tr.Side === 'LONG' ? (px - tr.Entry) : (tr.Entry - px);
    const unreal = move * tr.Contracts * sp.contract_value - tr.Entry * tr.Contracts * sp.contract_value * sp.taker_fee * 2 * 1.18;
    const margin = CapitalAllocator.tradeMarginUsd(tr, universe.specs);
    const roePct = (unreal / Math.max(margin, 1e-6)) * 100;
    const peakRoe = Math.max(toNum(tr._peak_roe, 0), roePct);
    tr._peak_roe = peakRoe;
    tr.ROE_Pct = Number(roePct.toFixed(2));

    // Dry-run SL/TP check
    if (tr.Status === 'DRY_RUN_OPEN') {
      const hitSl = (tr.Side === 'LONG' && px <= tr.Stop_Loss) || (tr.Side === 'SHORT' && px >= tr.Stop_Loss);
      const hitTp = tr.Take_Profit > 0 && ((tr.Side === 'LONG' && px >= tr.Take_Profit) || (tr.Side === 'SHORT' && px <= tr.Take_Profit));
      if (hitSl || hitTp) {
        const exitPx = hitTp ? tr.Take_Profit : tr.Stop_Loss;
        await executeCloseTrade(tr, exitPx, hitTp ? 'TAKE_PROFIT' : (unreal >= 0 ? 'TRAILED_PROFIT' : 'STOP_LOSS'));
        continue;
      }
    }

    // -18% Loss Analysis Gate
    if (roePct <= cfg.loss18Trigger && !tr._loss18Reviewed && ind) {
      tr._loss18Reviewed = true;
      const allocSnap = allocator.snapshot(trades, universe.specs, availPool);
      const res = await runLoss18Analysis({ tr, sym, ind, sp, roePct, allocSnap, router, maxDcaAdds: 1 });
      logTerm(`[-18% LOSS ANALYSIS] ${sym} (${roePct.toFixed(1)}% ROE) -> ${res.decision}: ${res.reason}`, 'warn');
      if (res.decision === 'SELL_CLOSE') {
        await executeCloseTrade(tr, px, 'AI_LOSS18_CUT');
        continue;
      }
      if (res.decision === 'BUY_MORE') {
        await executeDcaAdd(tr, px, sp);
        continue;
      }
    }

    // 4h Swing Horizon
    const ageSec = (Date.now() / 1000) - toNum(tr._open_ts, Date.now() / 1000);
    if (sleeve === 'SWING_4H' && ageSec >= 14400 && (roePct >= 10 || roePct <= -5)) {
      await executeCloseTrade(tr, px, 'SWING_4H_HORIZON');
      continue;
    }

    // Binance-Style ROE Profit Ratchet
    let lockRoe = null;
    if (sleeve === 'SWING_4H') {
      if (peakRoe >= 130) lockRoe = Math.max(90, peakRoe * 0.72);
      else if (peakRoe >= 75) lockRoe = 45;
      else if (peakRoe >= 35) lockRoe = 15;
      else if (peakRoe >= 15) lockRoe = 1.2;
    } else {
      if (peakRoe >= 15) lockRoe = Math.max(10, peakRoe * 0.65);
      else if (peakRoe >= 10) lockRoe = Math.max(5.5, roePct * 0.55);
      else if (peakRoe >= 6) lockRoe = 1.0;
    }

    if (lockRoe !== null) {
      const rtFeePx = tr.Entry * (sp.taker_fee + sp.maker_fee) * 1.18;
      const lockMove = tr.Entry * ((lockRoe / 100) / tr.Leverage) + rtFeePx;
      const cand = roundToTick(tr.Side === 'LONG' ? tr.Entry + lockMove : tr.Entry - lockMove, sp.tick_size);
      const valid = (tr.Side === 'LONG' && cand > tr.Stop_Loss + sp.tick_size && cand < px - 2 * sp.tick_size)
        || (tr.Side === 'SHORT' && cand < tr.Stop_Loss - sp.tick_size && cand > px + 2 * sp.tick_size);
      if (valid) {
        if (cfg.execMode === 'live' && tr.Status === 'OPEN') {
          try {
            const closeSide = tr.Side === 'LONG' ? 'sell' : 'buy';
            const slRes = await delta.placeReduceOnlyStopLoss(sp.product_id, closeSide, tr.Contracts, cand);
            if (tr.SL_ID) await delta.cancelOrder(sp.product_id, tr.SL_ID);
            tr.SL_ID = slRes?.result?.id || tr.SL_ID;
          } catch (e) {
            logTerm(`[TRAIL WARN] ${sym}: ${e.message}`, 'warn');
          }
        }
        tr.Stop_Loss = cand;
        logTerm(`[TRAIL SL] ${sym} (${sleeve}) SL -> ${cand} (peakROE=+${peakRoe.toFixed(1)}%)`, 'ok');
        saveTrades();
      }
    }
  }
}

async function runBotCycle() {
  cycle += 1;
  try {
    await universe.refreshUniverse(false);
    await universe.refreshTickersSnapshot(false);

    if (cfg.execMode === 'live' && cfg.deltaKey && cfg.deltaSecret) {
      try {
        const bals = await delta.getBalances();
        for (const b of bals) {
          if (b.asset_symbol === 'USD' || b.asset_symbol === 'USDT') {
            liveWalletUsd = Math.max(toNum(b.balance, 0), toNum(b.available_balance, 0));
            liveWalletInr = toNum(b.available_balance_inr, 0);
          }
        }
      } catch (e) {
        logTerm(`[WALLET WARN] ${e.message}`, 'warn');
      }
    }

    const openSyms = new Set(trades.filter((t) => OPEN_STATUSES.has(t.Status)).map((t) => String(t.Symbol).toUpperCase()));
    const scanSyms = universe.selectActiveScanSymbols(openSyms, 8);
    const need4h = new Set([CORE_SYMBOL, ...openSyms, ...scanSyms.slice(0, 3)]);

    const results = await Promise.allSettled(
      scanSyms.map(async (sym) => {
        const [df5, df1, df4] = await Promise.all([
          cache.get(sym, '5m'),
          cache.get(sym, '1m'),
          need4h.has(sym) ? cache.get(sym, '4h') : Promise.resolve(null),
        ]);
        return { sym, ind: computeIndicators(df5, df1, df4) };
      })
    );

    indMap = new Map();
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value.ind) {
        indMap.set(r.value.sym, r.value.ind);
      }
    }

    const availPool = getAvailPool();
    await manageOpenTradesStep(availPool);

    const pw = pacer.update(trades, indMap, universe.specs, universe.tickers, availPool);
    const snap = allocator.snapshot(trades, universe.specs, availPool);

    if (!running || !router.hasAnyProvider()) {
      renderDashboard();
      return;
    }

    if (snap.scalpSlotsLeft <= 0 && snap.swingSlotsLeft <= 0) {
      renderDashboard();
      return;
    }

    const scored = [];
    for (const [sym, ind] of indMap.entries()) {
      if (openSyms.has(sym)) continue;
      if (Date.now() < (symbolCooldownUntil.get(sym) || 0)) continue;
      const sp = universe.specs.get(sym);
      if (!sp) continue;
      const tk = universe.tickers.get(sym);
      const edge = scoreCandidateEdge(ind, sp, tk, universe.moverTags.get(sym) || '');
      if (edge >= (pw.turboMode ? 42 : 48)) scored.push({ edge, sym, ind });
    }
    scored.sort((a, b) => b.edge - a.edge);

    if (scored.length > 0 && (Date.now() - lastAiCallMs) >= 5000) {
      const candLines = scored.slice(0, 6).map(({ edge, sym, ind }) => {
        const sp = universe.specs.get(sym);
        const tk = universe.tickers.get(sym) || {};
        const chg24 = toNum(tk.mark_change_24h, 0).toFixed(2);
        const spr = tickerSpreadBps(tk);
        const tag = universe.moverTags.get(sym) || 'MOVER';
        return `${sym}|TAG=${tag}|24H=${chg24}%|SCORE=${edge}|SPREAD=${spr ?? 'NA'}|TRIG=${ind.triggers}|HTF=${ind.htf}|H4=${ind.h4_htf}|M1=${ind.m1_dir}|PX=${ind.px}|dEMA=${ind.dist_ema21_atr}|ATR=${ind.atr}|RSI=${ind.rsi}|VOL_R=${ind.vol_ratio}|MAX_LEV=${sp.max_leverage}x`;
      });

      const modeHint = pw.turboMode
        ? `MODE=TURBO_PACE (${pw.tradesOpened}/${pw.minTrades} trades in 10m window, ${pw.remaining}s left)`
        : 'MODE=NORMAL';
      const sleeveHint = `SCALP_SLOTS=${snap.scalpSlotsLeft} ($${snap.freeScalp.toFixed(2)}) | SWING_SLOTS=${snap.swingSlotsLeft} ($${snap.freeSwing.toFixed(2)})`;
      const payload = `${modeHint}\n${sleeveHint}\nRANKED_CANDIDATES:\n${candLines.join('\n')}\nReturn ONE JSON object.`;

      lastAiCallMs = Date.now();
      const sig = await router.ask(DEFAULT_RULES_PROMPT, payload);
      let sym = String(sig.sym || scored[0].sym).toUpperCase().trim();
      if (!indMap.has(sym)) sym = scored[0].sym;
      let sleeve = normalizeSleeve(sig.sleeve);
      if (snap.swingSlotsLeft <= 0 && sleeve === 'SWING_4H' && snap.scalpSlotsLeft > 0) sleeve = 'SCALP_10M';
      else if (snap.scalpSlotsLeft <= 0 && sleeve === 'SCALP_10M' && snap.swingSlotsLeft > 0) sleeve = 'SWING_4H';

      const act = String(sig.act || 'HOLD').toUpperCase();
      const setup = String(sig.setup || 'A').toUpperCase();
      const conf = toNum(sig.conf, 0);
      const why = String(sig.why || '');

      logTerm(`[AI ${sig._provider}] ${act} ${sym} (${sleeve}) setup=${setup} conf=${conf}/10 — "${why}"`, 'ai');

      const minConf = pw.turboMode ? 5.5 : 6.0;
      if ((act === 'LONG' || act === 'SHORT') && conf >= minConf) {
        const sp = universe.specs.get(sym);
        const indSym = indMap.get(sym);
        const entry = toNum(universe.tickers.get(sym)?.mark_price, indSym.px);
        const { plan, reason } = computeDualSleevePlan({
          act, sleeve, setup, entry,
          rawSl: toNum(sig.sl, 0), rawTp: toNum(sig.tp1, 0),
          ind: indSym, sp, allocSnap: snap,
          maxScalpLev: cfg.maxScalpLev, maxSwingLev: cfg.maxSwingLev,
          minScalpRoePct: cfg.minScalpRoe, swingTargetRoePct: cfg.swingTpRoe,
          conf, turboMode: pw.turboMode,
        });

        if (!plan) {
          logTerm(`[QUANT VETO] ${sym} ${act}: ${reason}`, 'warn');
        } else {
          const isLive = cfg.execMode === 'live' && cfg.deltaKey && cfg.deltaSecret;
          let orderId = 'DRY_RUN';
          let slId = 'DRY_RUN';
          let tpId = 'DRY_RUN';
          let fillEntry = entry;

          if (isLive) {
            await delta.setLeverage(sp.product_id, plan.leverage);
            const side = act === 'LONG' ? 'buy' : 'sell';
            const closeSide = act === 'LONG' ? 'sell' : 'buy';
            const ord = await delta.placeMarketOrder(sp.product_id, side, plan.contracts);
            orderId = ord?.result?.id || 'LIVE';
            const slRes = await delta.placeReduceOnlyStopLoss(sp.product_id, closeSide, plan.contracts, plan.stop);
            slId = slRes?.result?.id || '';
            try {
              const tpRes = await delta.placeReduceOnlyTakeProfit(sp.product_id, closeSide, plan.contracts, plan.tp);
              tpId = tpRes?.result?.id || '';
            } catch (_) {}
          }

          const newRow = {
            Time_IST: new Date().toLocaleString('sv-SE'),
            Symbol: sym,
            Bucket: sp.bucket,
            Sleeve: plan.sleeve,
            Setup: setup,
            Side: act,
            Contracts: plan.contracts,
            Leverage: plan.leverage,
            Margin_USD: plan.margin_usd,
            Entry: fillEntry,
            Exit_Price: null,
            Stop_Loss: plan.stop,
            Take_Profit: plan.tp,
            ROE_Pct: 0,
            DCA_Count: 0,
            Gross_PnL: 0,
            Fees_Funding: 0,
            Net_PnL: 0,
            R_Multiple: 0,
            Status: isLive ? 'OPEN' : 'DRY_RUN_OPEN',
            Exit_Reason: '',
            API_Used: sig._provider,
            Order_ID: orderId,
            SL_ID: slId,
            TP_ID: tpId,
            _init_stop_dist: plan.stop_dist,
            _peak_roe: 0,
            _dca_count: 0,
            _loss18Reviewed: false,
            _open_ts: Date.now() / 1000,
          };
          trades.push(newRow);
          saveTrades();
          logTerm(
            `[${isLive ? 'LIVE ENTRY' : 'PAPER ENTRY'}] ${act} ${sym} (${plan.sleeve}) x${plan.contracts} @${plan.leverage}x | Margin=$${plan.margin_usd} | Entry=${fillEntry} SL=${plan.stop} TP=${plan.tp} (+${plan.expected_tp_roe}% ROE)`,
            'ok'
          );
        }
      }
    }
  } catch (err) {
    logTerm(`[LOOP ERR] ${err.message}`, 'err');
  }
  renderDashboard();
}

async function manualCloseSymbol(sym) {
  const tr = trades.find((t) => OPEN_STATUSES.has(t.Status) && t.Symbol === sym);
  if (!tr) return;
  const px = indMap.get(sym)?.px || toNum(universe.tickers.get(sym)?.mark_price, tr.Entry);
  await executeCloseTrade(tr, px, 'MANUAL_CLOSE');
  renderDashboard();
}

async function flattenAllOpen() {
  const openT = trades.filter((t) => OPEN_STATUSES.has(t.Status));
  for (const tr of openT) {
    const px = indMap.get(tr.Symbol)?.px || toNum(universe.tickers.get(tr.Symbol)?.mark_price, tr.Entry);
    await executeCloseTrade(tr, px, 'FLATTEN_ALL');
  }
  renderDashboard();
}

// ---------------------------------------------------------------------------
// Modal & Event Bindings
// ---------------------------------------------------------------------------
function openConnectModal() {
  document.getElementById('inp-gemini-key').value = cfg.geminiKey;
  document.getElementById('inp-gemini-model').value = cfg.geminiModel;
  document.getElementById('inp-delta-url').value = cfg.deltaUrl;
  document.getElementById('inp-delta-key').value = cfg.deltaKey;
  document.getElementById('inp-delta-secret').value = cfg.deltaSecret;
  document.getElementById('inp-groq-key').value = cfg.groqKey;
  document.getElementById('inp-groq-model').value = cfg.groqModel;
  document.getElementById('inp-nvidia-key').value = cfg.nvidiaKey;
  document.getElementById('inp-paper-equity').value = cfg.paperEquity;
  document.getElementById('inp-total-pct').value = cfg.totalPct;
  document.getElementById('inp-scalp-pct').value = cfg.scalpPct;
  document.getElementById('inp-swing-pct').value = cfg.swingPct;
  document.getElementById('inp-scalp-lev').value = cfg.maxScalpLev;
  document.getElementById('inp-swing-lev').value = cfg.maxSwingLev;
  document.getElementById('inp-loss18').value = cfg.loss18Trigger;
  document.getElementById('inp-swing-tp').value = cfg.swingTpRoe;
  document.getElementById('inp-min-trades').value = cfg.minTrades10m;
  document.getElementById('inp-min-scalp-roe').value = cfg.minScalpRoe;
  document.getElementById('inp-remember-local').checked = cfg.rememberLocal;
  document.getElementById('connect-modal').classList.remove('hidden');
}

function closeConnectModal() {
  document.getElementById('connect-modal').classList.add('hidden');
}

function applyNewConfigFromForm() {
  cfg.geminiKey = document.getElementById('inp-gemini-key').value.trim();
  cfg.geminiModel = document.getElementById('inp-gemini-model').value;
  cfg.deltaUrl = document.getElementById('inp-delta-url').value;
  cfg.deltaKey = document.getElementById('inp-delta-key').value.trim();
  cfg.deltaSecret = document.getElementById('inp-delta-secret').value.trim();
  cfg.groqKey = document.getElementById('inp-groq-key').value.trim();
  cfg.groqModel = document.getElementById('inp-groq-model').value.trim() || 'llama-3.3-70b-versatile';
  cfg.nvidiaKey = document.getElementById('inp-nvidia-key').value.trim();
  cfg.paperEquity = Math.max(10, toNum(document.getElementById('inp-paper-equity').value, 1000));
  cfg.totalPct = Math.min(90, Math.max(10, toNum(document.getElementById('inp-total-pct').value, 75)));
  cfg.scalpPct = Math.max(5, toNum(document.getElementById('inp-scalp-pct').value, 50));
  cfg.swingPct = Math.max(5, toNum(document.getElementById('inp-swing-pct').value, 25));
  cfg.maxScalpLev = Math.max(1, toNum(document.getElementById('inp-scalp-lev').value, 25));
  cfg.maxSwingLev = Math.max(1, toNum(document.getElementById('inp-swing-lev').value, 30));
  cfg.loss18Trigger = toNum(document.getElementById('inp-loss18').value, -18);
  cfg.swingTpRoe = Math.max(20, toNum(document.getElementById('inp-swing-tp').value, 200));
  cfg.minTrades10m = Math.max(1, toNum(document.getElementById('inp-min-trades').value, 2));
  cfg.minScalpRoe = Math.max(2, toNum(document.getElementById('inp-min-scalp-roe').value, 10));
  cfg.rememberLocal = document.getElementById('inp-remember-local').checked;

  saveConfig();
  delta = buildDelta();
  router = buildRouter();
  universe = new LiveMoverUniverse(delta);
  cache = new CandleCache(delta);
  pacer = buildPacer();
  allocator = buildAllocator();
  renderDashboard();
}

function startBotLoop() {
  if (!router.hasAnyProvider()) {
    openConnectModal();
    logTerm('Connect your Google AI Studio Gemini API Key first to activate trading.', 'warn');
    return;
  }
  if (cfg.execMode === 'live' && (!cfg.deltaKey || !cfg.deltaSecret)) {
    openConnectModal();
    logTerm('Live mode requires your Delta Exchange API Key & Secret.', 'warn');
    return;
  }
  running = true;
  logTerm(`BOT ACTIVATED (${cfg.execMode.toUpperCase()}) | ${cfg.totalPct}% Active (${cfg.scalpPct}% Scalp / ${cfg.swingPct}% 4h Swing)`, 'ok');
  if (loopTimer) clearInterval(loopTimer);
  runBotCycle();
  loopTimer = setInterval(runBotCycle, 5000);
  renderDashboard();
}

function stopBotLoop() {
  running = false;
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  logTerm('Bot paused. Public live scanner remains active.', 'warn');
  renderDashboard();
}

function exportTradesCsv() {
  const cols = ['Time_IST', 'Symbol', 'Sleeve', 'Setup', 'Side', 'Contracts', 'Leverage', 'Margin_USD', 'Entry', 'Exit_Price', 'Stop_Loss', 'Take_Profit', 'ROE_Pct', 'Net_PnL', 'Status', 'Exit_Reason', 'API_Used'];
  const lines = [cols.join(',')];
  for (const t of trades) {
    lines.push(cols.map((c) => JSON.stringify(t[c] ?? '')).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `delta_ai_pnl_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// Wire DOM events
document.getElementById('btn-open-connect').addEventListener('click', openConnectModal);
document.getElementById('btn-open-connect-delta').addEventListener('click', openConnectModal);
document.getElementById('btn-banner-connect').addEventListener('click', openConnectModal);
document.getElementById('btn-banner-demo').addEventListener('click', () => {
  cfg.execMode = 'paper';
  saveConfig();
  if (!router.hasAnyProvider()) openConnectModal();
  else startBotLoop();
});
document.getElementById('btn-close-modal').addEventListener('click', closeConnectModal);

document.getElementById('api-config-form').addEventListener('submit', (e) => {
  e.preventDefault();
  applyNewConfigFromForm();
  closeConnectModal();
  logTerm('API credentials & v4.0 parameters saved in browser.', 'ok');
  runBotCycle();
});

document.getElementById('btn-clear-keys').addEventListener('click', () => {
  cfg = { ...defaultConfig };
  localStorage.removeItem(STORAGE_CFG_KEY);
  sessionStorage.removeItem(STORAGE_CFG_KEY);
  liveWalletUsd = 0;
  stopBotLoop();
  openConnectModal();
  logTerm('All saved API keys wiped from browser storage.', 'warn');
});

document.getElementById('btn-test-gemini').addEventListener('click', async () => {
  const key = document.getElementById('inp-gemini-key').value.trim();
  const model = document.getElementById('inp-gemini-model').value;
  const out = document.getElementById('msg-test-gemini');
  if (!key) { out.textContent = 'Enter Gemini API key first.'; out.className = 'test-msg neg'; return; }
  out.textContent = 'Testing Google AI Studio...'; out.className = 'test-msg muted';
  try {
    const tmp = new WebLLMRouter({ geminiKey: key, geminiModel: model });
    await tmp.testGemini();
    out.textContent = `Connected (${model} OK)`; out.className = 'test-msg pos';
  } catch (err) {
    out.textContent = err.message; out.className = 'test-msg neg';
  }
});

document.getElementById('btn-test-delta').addEventListener('click', async () => {
  const url = document.getElementById('inp-delta-url').value;
  const key = document.getElementById('inp-delta-key').value.trim();
  const sec = document.getElementById('inp-delta-secret').value.trim();
  const out = document.getElementById('msg-test-delta');
  if (!key || !sec) { out.textContent = 'Enter Delta API Key & Secret.'; out.className = 'test-msg neg'; return; }
  out.textContent = 'Verifying wallet & signature...'; out.className = 'test-msg muted';
  try {
    const tmp = new DeltaWebClient({ baseUrl: url, apiKey: key, apiSecret: sec });
    const bals = await tmp.getBalances();
    let usd = 0;
    for (const b of bals) {
      if (b.asset_symbol === 'USD' || b.asset_symbol === 'USDT') usd = Math.max(usd, toNum(b.available_balance, 0));
    }
    liveWalletUsd = usd;
    out.textContent = `Wallet OK ($${usd.toFixed(4)} USD available)`; out.className = 'test-msg pos';
  } catch (err) {
    out.textContent = err.message; out.className = 'test-msg neg';
  }
});

document.querySelectorAll('[data-exec-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.execMode;
    if (next === 'live' && (!cfg.deltaKey || !cfg.deltaSecret)) {
      openConnectModal();
      logTerm('Add your Delta Exchange API Key & Secret before enabling LIVE trading.', 'warn');
      return;
    }
    if (next === 'live' && !window.confirm('Switch to REAL MONEY LIVE execution on Delta Exchange?')) return;
    cfg.execMode = next;
    saveConfig();
    renderDashboard();
    logTerm(`Execution mode switched to ${next.toUpperCase()}.`, next === 'live' ? 'warn' : 'info');
  });
});

document.getElementById('btn-toggle-bot').addEventListener('click', () => {
  if (running) stopBotLoop();
  else startBotLoop();
});

document.getElementById('btn-flatten-all').addEventListener('click', flattenAllOpen);
document.getElementById('btn-clear-logs').addEventListener('click', () => {
  document.getElementById('terminal-log').innerHTML = '';
});
document.getElementById('btn-export-csv').addEventListener('click', exportTradesCsv);
document.getElementById('btn-clear-history').addEventListener('click', () => {
  trades = trades.filter((t) => OPEN_STATUSES.has(t.Status));
  saveTrades();
  renderDashboard();
});

document.querySelectorAll('[data-mover-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    moverTab = btn.dataset.moverTab;
    document.querySelectorAll('[data-mover-tab]').forEach((b) => b.classList.toggle('active', b === btn));
    renderMoversTable();
  });
});

// Initial live public market feed preview (runs immediately even before keys are entered)
logTerm('Loading live 24h Top 25 Gainers, Top 25 Losers & BTCUSD from Delta Exchange...', 'info');
runBotCycle();
setInterval(() => {
  if (!running) runBotCycle();
}, 15000);
