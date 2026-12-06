/**
 * engine.js — Delta AI Studio Bot v4.0 Engine (Browser ES6 & Node 24 Compatible)
 *
 * - Delta Exchange v2 REST Client with Web Crypto HMAC-SHA256 signing
 * - Google AI Studio (Gemini) + Groq + Optional Local Proxy (NVIDIA) Circular Router
 * - Live 24h Top 25 Gainers + Top 25 Losers + BTCUSD Universe
 * - 1m / 5m / 4h Technical Indicators & Scoring
 * - 75% Capital Allocator (50% SCALP_10M + 25% SWING_4H + 25% Reserve)
 * - 10-Minute Pacer (>= 2 trades, >= +10% target)
 * - -18% ROE Loss AI Analysis (BUY_MORE max 1 DCA vs SELL_CLOSE) & Binance Profit Ratchet
 */

export const CORE_SYMBOL = 'BTCUSD';
export const RES_SEC = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400 };
export const OPEN_STATUSES = new Set(['OPEN', 'DRY_RUN_OPEN']);
export const CLOSED_STATUSES = new Set(['CLOSED', 'DRY_RUN_CLOSED']);

export const DEFAULT_RULES_PROMPT = `ROLE: Aggressive Institutional Crypto Perpetuals Strategist (Binance Market-Maker Discipline).
UNIVERSE: Trade ONLY from RANKED_CANDIDATES (BTCUSD + Live 24h Top 25 Gainers + Top 25 Losers).

DUAL-SLEEVE ARCHITECTURE (75% Active Capital | 25% Untouched Reserve):
1. SCALP (50% capital, 5m + 1m execution): Target >= +10% ROE net of fees per trade. Pace >= 2 trades per 10 minutes across the strongest movers.
2. SWING (25% capital, 4h + 15m + 5m execution): Hold up to 4 hours targeting +200% ROE on high-conviction 4h trend breakouts or pullbacks.

BINANCE PROFIT & STRICT RISK RULES:
1. Fee & Spread Edge: Prefer tight-spread, high-turnover pairs (SPREAD_BPS <= 25). Never enter if expected move cannot clear round-trip fees + GST by >= 3.5x.
2. Trend & Momentum Confluence:
   - LONG when HTF=UP (or 5m RSI <= 35 sweep bounce with M1=UP or WICK_BULL=True) and RSI <= 76 and DIST_EMA21_ATR <= +1.85.
   - SHORT when HTF=DOWN (or 5m RSI >= 65 sweep rejection with M1=DOWN or WICK_BEAR=True) and RSI >= 24 and DIST_EMA21_ATR >= -1.85.
   - For SWING sleeve: require 4h trend alignment (H4_HTF matches direction) and strong 4h/5m structure.
3. Setups:
   A = Pullback to EMA21 or VWAP with 1m confirmation.
   B = HI20/LO20 breakout or retest with VOL_R >= 1.0.
   C = RSI extreme sweep + 1m rejection wick/flip (counter-trend fade).
   D = 4h macro trend continuation / expansion wave (ideal for SWING +200% ROE).
4. Anti-Trap Discipline: Never chase vertical parabolic spikes far above EMA21 without 1m support; never output HOLD when RANKED_CANDIDATES contains a clean setup (conf >= 6 normal, >= 5.5 in TURBO_MODE).
5. Capital Preservation: Place structural SL strictly inside safe distance; trailing breakeven at +6% ROE protects principal automatically.

OUTPUT ONLY ONE VALID JSON OBJECT (no markdown, no extra text):
{"sym":"<SYMBOL>","sleeve":"SCALP|SWING","act":"LONG|SHORT|HOLD","setup":"A|B|C|D","conf":0-10,"sl":0.0,"tp1":0.0,"why":"max 12 words"}`;

export function toNum(x, fallback = 0) {
  if (x === null || x === undefined || x === '') return fallback;
  const n = Number(x);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeSleeve(raw) {
  const s = String(raw || '').toUpperCase().trim();
  if (s.includes('SWING') || s.includes('4H')) return 'SWING_4H';
  return 'SCALP_10M';
}

export function roundToTick(price, tick, mode = 'nearest') {
  if (!tick || tick <= 0) return Number(price.toFixed(6));
  const inv = 1 / tick;
  const scaled = price * inv;
  let stepped;
  if (mode === 'up') stepped = Math.ceil(scaled - 1e-12);
  else if (mode === 'down') stepped = Math.floor(scaled + 1e-12);
  else stepped = Math.round(scaled);
  const dec = Math.max(0, Math.ceil(-Math.log10(tick)));
  return Number((stepped * tick).toFixed(Math.min(8, dec + 2)));
}

export function fmtPrice(x) {
  if (!Number.isFinite(x)) return '0';
  return Number(x.toPrecision(10)).toString();
}

export function tickerSpreadBps(t) {
  const q = t?.quotes || {};
  const bid = toNum(q.best_bid, 0);
  const ask = toNum(q.best_ask, 0);
  if (bid > 0 && ask > 0 && ask >= bid) {
    return Number((((ask - bid) / ((ask + bid) / 2)) * 1e4).toFixed(2));
  }
  return null;
}

export function parseJsonSafely(raw) {
  const cleaned = String(raw || '')
    .replace(/^```(?:json)?\s*/gim, '')
    .replace(/\s*```$/gim, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed) && parsed.length) {
      const dicts = parsed.filter((x) => x && typeof x === 'object');
      if (dicts.length) return dicts[0];
    }
  } catch (_) {}

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(cleaned.slice(start, end + 1));
      if (obj && typeof obj === 'object') return obj;
    } catch (_) {}
  }
  throw new Error(`Could not parse JSON from: ${cleaned.slice(0, 120)}`);
}

export async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ===========================================================================
// Delta Exchange Client
// ===========================================================================
export class DeltaWebClient {
  constructor({ baseUrl = 'https://api.india.delta.exchange', apiKey = '', apiSecret = '' } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey.trim();
    this.apiSecret = apiSecret.trim();
    this.appliedLeverage = new Map();
  }

  async _request(method, path, { params = null, payload = null, auth = false } = {}) {
    const upper = method.toUpperCase();
    let queryStr = '';
    if (params && Object.keys(params).length > 0) {
      const sorted = Object.keys(params).sort().map((k) => [k, String(params[k])]);
      queryStr = new URLSearchParams(sorted).toString();
    }
    const bodyStr = payload ? JSON.stringify(payload) : '';
    const url = `${this.baseUrl}${path}${queryStr ? `?${queryStr}` : ''}`;

    const headers = { Accept: 'application/json' };
    if (payload) headers['Content-Type'] = 'application/json';

    if (auth) {
      if (!this.apiKey || !this.apiSecret) {
        throw new Error('Delta API Key & Secret are required for live authenticated calls.');
      }
      const ts = String(Math.floor(Date.now() / 1000));
      const sigPath = queryStr ? `${path}?${queryStr}` : path;
      const msg = `${upper}${ts}${sigPath}${bodyStr}`;
      const sig = await hmacSha256Hex(this.apiSecret, msg);
      headers['api-key'] = this.apiKey;
      headers['timestamp'] = ts;
      headers['signature'] = sig;
    }

    const resp = await fetch(url, {
      method: upper,
      headers,
      body: payload ? bodyStr : undefined,
    });

    if (resp.status === 429) {
      const resetMs = toNum(resp.headers.get('X-RATE-LIMIT-RESET'), 1000);
      await new Promise((r) => setTimeout(r, Math.min(2500, Math.max(350, resetMs))));
      return this._request(method, path, { params, payload, auth });
    }

    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = { raw: text };
    }

    if (!resp.ok) {
      const errCode = data?.error?.code || '';
      const clientIp = data?.error?.context?.client_ip || '';
      const extra = errCode === 'ip_not_whitelisted_for_api_key' && clientIp
        ? ` (Whitelist your IP ${clientIp} in Delta Exchange API settings)`
        : '';
      throw new Error(`HTTP ${resp.status} on ${upper} ${path}: ${text.slice(0, 220)}${extra}`);
    }
    return data;
  }

  static specFromProduct(p) {
    const sym = String(p.symbol || '').toUpperCase();
    const imPct = toNum(p.initial_margin, 5.0);
    const mmPct = toNum(p.maintenance_margin, imPct * 0.5);
    const levRaw = p.default_leverage;
    const maxLev = levRaw ? Math.round(toNum(levRaw, 20)) : Math.round(100 / Math.max(imPct, 0.1));
    return {
      product_id: Number(p.id),
      symbol: sym,
      contract_value: toNum(p.contract_value, 1.0),
      tick_size: toNum(p.tick_size, 0.01),
      im_pct: imPct,
      mm_pct: mmPct,
      max_leverage: Math.max(1, maxLev),
      taker_fee: toNum(p.taker_commission_rate, 0.0005),
      maker_fee: toNum(p.maker_commission_rate, 0.0002),
      bucket: sym === CORE_SYMBOL ? 'BTC' : 'MOVER',
    };
  }

  async getAllPerpProducts() {
    const res = await this._request('GET', '/v2/products', { params: { contract_types: 'perpetual_futures' } });
    return Array.isArray(res.result) ? res.result : [];
  }

  async getAllPerpTickers() {
    const res = await this._request('GET', '/v2/tickers', { params: { contract_types: 'perpetual_futures' } });
    return Array.isArray(res.result) ? res.result : [];
  }

  async getTicker(symbol = CORE_SYMBOL) {
    const res = await this._request('GET', `/v2/tickers/${symbol}`);
    return res.result || {};
  }

  async getCandles(symbol = CORE_SYMBOL, resolution = '5m', lookbackSec = 86400) {
    const end = Math.floor(Date.now() / 1000);
    const start = end - lookbackSec;
    const res = await this._request('GET', '/v2/history/candles', {
      params: { symbol, resolution, start, end },
    });
    const rows = Array.isArray(res.result) ? res.result : [];
    return rows
      .map((r) => ({
        time: toNum(r.time),
        open: toNum(r.open),
        high: toNum(r.high),
        low: toNum(r.low),
        close: toNum(r.close),
        volume: toNum(r.volume),
      }))
      .filter((r) => Number.isFinite(r.close) && r.close > 0)
      .sort((a, b) => a.time - b.time);
  }

  async getBalances() {
    const res = await this._request('GET', '/v2/wallet/balances', { auth: true });
    return Array.isArray(res.result) ? res.result : [];
  }

  async getPositions() {
    const res = await this._request('GET', '/v2/positions/margined', { auth: true });
    const rows = Array.isArray(res.result) ? res.result : [];
    return rows.filter((p) => Math.abs(toNum(p.size, 0)) > 0);
  }

  async getOpenOrders(productId = null) {
    const params = { state: 'open' };
    if (productId !== null && productId !== undefined) params.product_id = productId;
    const res = await this._request('GET', '/v2/orders', { params, auth: true });
    return Array.isArray(res.result) ? res.result : [];
  }

  async cancelOrder(productId, orderId) {
    if (!orderId || String(orderId) === 'DRY_RUN') return;
    await this._request('DELETE', '/v2/orders', {
      payload: { id: Number(orderId), product_id: Number(productId) },
      auth: true,
    });
  }

  async cancelProductOrders(productId) {
    try {
      const orders = await this.getOpenOrders(productId);
      for (const o of orders) {
        if (o.id) {
          try { await this.cancelOrder(productId, o.id); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  async setLeverage(productId, leverage) {
    const lev = Math.max(1, Math.round(leverage));
    if (this.appliedLeverage.get(productId) === lev) return;
    await this._request('POST', `/v2/products/${productId}/orders/leverage`, {
      payload: { leverage: String(lev) },
      auth: true,
    });
    this.appliedLeverage.set(productId, lev);
  }

  async placeMarketOrder(productId, side, size, reduceOnly = false) {
    const payload = {
      product_id: Number(productId),
      size: Math.round(size),
      side: side.toLowerCase(),
      order_type: 'market_order',
    };
    if (reduceOnly) payload.reduce_only = true;
    return this._request('POST', '/v2/orders', { payload, auth: true });
  }

  async placeReduceOnlyStopLoss(productId, closeSide, size, stopPrice) {
    const payload = {
      product_id: Number(productId),
      size: Math.round(size),
      side: closeSide.toLowerCase(),
      order_type: 'market_order',
      stop_order_type: 'stop_loss_order',
      stop_price: fmtPrice(stopPrice),
      reduce_only: true,
    };
    return this._request('POST', '/v2/orders', { payload, auth: true });
  }

  async placeReduceOnlyTakeProfit(productId, closeSide, size, tpPrice) {
    const payload = {
      product_id: Number(productId),
      size: Math.round(size),
      side: closeSide.toLowerCase(),
      order_type: 'limit_order',
      limit_price: fmtPrice(tpPrice),
      reduce_only: true,
    };
    return this._request('POST', '/v2/orders', { payload, auth: true });
  }

  async getFills(pageSize = 100) {
    const res = await this._request('GET', '/v2/fills', { params: { page_size: pageSize }, auth: true });
    return Array.isArray(res.result) ? res.result : [];
  }
}

// ===========================================================================
// Google AI Studio (Gemini) + Optional Groq / Local NVIDIA Circular Router
// ===========================================================================
export class WebLLMRouter {
  constructor({ geminiKey = '', geminiModel = 'gemini-2.5-flash', groqKey = '', groqModel = 'llama-3.3-70b-versatile', nvidiaKey = '', nvidiaModel = 'nvidia/nemotron-3.5-lightning-30b-a3b', localProxyBase = '' } = {}) {
    this.geminiKey = geminiKey.trim();
    this.geminiModel = geminiModel.trim() || 'gemini-2.5-flash';
    this.groqKey = groqKey.trim();
    this.groqModel = groqModel.trim() || 'llama-3.3-70b-versatile';
    this.nvidiaKey = nvidiaKey.trim();
    this.nvidiaModel = nvidiaModel.trim() || 'nvidia/nemotron-3.5-lightning-30b-a3b';
    this.localProxyBase = localProxyBase;
    this.cooldownUntil = { gemini: 0, groq: 0, nvidia: 0 };
    this.index = 0;
  }

  hasAnyProvider() {
    return Boolean(this.geminiKey || this.groqKey || (this.nvidiaKey && this.localProxyBase));
  }

  _providers() {
    const list = [];
    if (this.geminiKey) list.push({ name: 'gemini', model: this.geminiModel });
    if (this.groqKey) list.push({ name: 'groq', model: this.groqModel });
    if (this.nvidiaKey && this.localProxyBase) list.push({ name: 'nvidia', model: this.nvidiaModel });
    return list;
  }

  async _callGemini(systemPrompt, userPayload) {
    const modelId = encodeURIComponent(this.geminiModel);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(this.geminiKey)}`;
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPayload }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 320,
        responseMimeType: 'application/json',
      },
    };
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}: ${text.slice(0, 180)}`);
    const data = JSON.parse(text);
    const out = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!out.trim()) throw new Error('Gemini returned empty response');
    return out;
  }

  async _callGroq(systemPrompt, userPayload) {
    const url = 'https://api.groq.com/openai/v1/chat/completions';
    const body = {
      model: this.groqModel,
      temperature: 0,
      max_tokens: 320,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPayload },
      ],
    };
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.groqKey}`,
      },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`Groq HTTP ${resp.status}: ${text.slice(0, 180)}`);
    const data = JSON.parse(text);
    const msg = data?.choices?.[0]?.message || {};
    const out = msg.content || msg.reasoning_content || '';
    if (!out.trim()) throw new Error('Groq returned empty response');
    return out;
  }

  async _callNvidiaViaProxy(systemPrompt, userPayload) {
    const url = `${this.localProxyBase}/api/proxy/nvidia`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.nvidiaKey,
        model: this.nvidiaModel,
        system_prompt: systemPrompt,
        user_payload: userPayload,
      }),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`NVIDIA Proxy HTTP ${resp.status}: ${text.slice(0, 180)}`);
    const data = JSON.parse(text);
    return data.content || text;
  }

  async testGemini() {
    const raw = await this._callGemini('Reply valid JSON only.', '{"ok":true,"provider":"google_ai_studio"}');
    return parseJsonSafely(raw);
  }

  async ask(systemPrompt, userPayload) {
    const providers = this._providers();
    if (!providers.length) {
      return { sym: CORE_SYMBOL, sleeve: 'SCALP', act: 'HOLD', setup: 'NONE', conf: 0, sl: 0, tp1: 0, why: 'no_ai_key_configured', _provider: 'none' };
    }
    const now = Date.now();
    for (let i = 0; i < providers.length; i++) {
      const idx = (this.index + i) % providers.length;
      const p = providers[idx];
      if (now < (this.cooldownUntil[p.name] || 0)) continue;
      try {
        let raw = '';
        if (p.name === 'gemini') raw = await this._callGemini(systemPrompt, userPayload);
        else if (p.name === 'groq') raw = await this._callGroq(systemPrompt, userPayload);
        else raw = await this._callNvidiaViaProxy(systemPrompt, userPayload);
        const parsed = parseJsonSafely(raw);
        parsed._provider = `${p.name} (${p.model})`;
        this.index = (idx + 1) % providers.length;
        return parsed;
      } catch (err) {
        this.cooldownUntil[p.name] = Date.now() + 45000;
        if (i === providers.length - 1) {
          return { sym: CORE_SYMBOL, sleeve: 'SCALP', act: 'HOLD', setup: 'NONE', conf: 0, sl: 0, tp1: 0, why: err.message.slice(0, 60), _provider: 'error' };
        }
      }
    }
    return { sym: CORE_SYMBOL, sleeve: 'SCALP', act: 'HOLD', setup: 'NONE', conf: 0, sl: 0, tp1: 0, why: 'all_providers_cooldown', _provider: 'none' };
  }
}

// ===========================================================================
// Live 24h Top 25 Gainers + Top 25 Losers + BTCUSD Universe & Candle Cache
// ===========================================================================
export class LiveMoverUniverse {
  constructor(delta, { topGainers = 25, topLosers = 25, minTurnoverUsd = 10000, maxSpreadBps = 35, moversRefreshSec = 120, tickersRefreshSec = 12 } = {}) {
    this.delta = delta;
    this.topGainersN = topGainers;
    this.topLosersN = topLosers;
    this.minTurnoverUsd = minTurnoverUsd;
    this.maxSpreadBps = maxSpreadBps;
    this.moversRefreshMs = moversRefreshSec * 1000;
    this.tickersRefreshMs = tickersRefreshSec * 1000;

    this.specs = new Map();
    this.tickers = new Map();
    this.gainers = [];
    this.losers = [];
    this.symbols = [CORE_SYMBOL];
    this.moverTags = new Map([[CORE_SYMBOL, 'CORE_BTC']]);
    this.lastUniverseMs = 0;
    this.lastTickersMs = 0;
    this._scanCursor = 0;
  }

  async refreshTickersSnapshot(force = false) {
    const now = Date.now();
    if (!force && (now - this.lastTickersMs) < this.tickersRefreshMs && this.tickers.size > 0) return;
    const allT = await this.delta.getAllPerpTickers();
    const map = new Map();
    for (const t of allT) {
      const s = String(t.symbol || '').toUpperCase();
      if (s) map.set(s, t);
    }
    if (map.size > 0) {
      this.tickers = map;
      this.lastTickersMs = now;
    }
  }

  async refreshUniverse(force = false) {
    const now = Date.now();
    if (!force && (now - this.lastUniverseMs) < this.moversRefreshMs && this.symbols.length > 1) return;

    const [prods] = await Promise.all([
      this.delta.getAllPerpProducts(),
      this.refreshTickersSnapshot(true),
    ]);

    for (const p of prods) {
      const sym = String(p.symbol || '').toUpperCase();
      if (!sym.endsWith('USD')) continue;
      if (p.state === 'live' && p.trading_status === 'operational') {
        this.specs.set(sym, DeltaWebClient.specFromProduct(p));
      }
    }

    const eligible = [];
    for (const [sym, t] of this.tickers.entries()) {
      if (!this.specs.has(sym)) continue;
      if (t.product_trading_status && t.product_trading_status !== 'operational') continue;
      if (t.mark_change_24h === null || t.mark_change_24h === undefined) continue;
      const turn = toNum(t.turnover_usd, 0);
      if (turn < this.minTurnoverUsd && sym !== CORE_SYMBOL) continue;
      const spr = tickerSpreadBps(t);
      if (spr !== null && spr > this.maxSpreadBps && sym !== CORE_SYMBOL) continue;
      eligible.push({ chg: toNum(t.mark_change_24h, 0), sym, t });
    }

    eligible.sort((a, b) => b.chg - a.chg);
    const gList = eligible.filter((x) => x.chg > 0).slice(0, this.topGainersN).map((x) => x.sym);
    const lList = [...eligible].reverse().filter((x) => x.chg < 0).slice(0, this.topLosersN).map((x) => x.sym);

    if (gList.length < this.topGainersN) {
      for (const x of eligible) {
        if (!gList.includes(x.sym) && gList.length < this.topGainersN) gList.push(x.sym);
      }
    }
    if (lList.length < this.topLosersN) {
      for (const x of [...eligible].reverse()) {
        if (!lList.includes(x.sym) && !gList.includes(x.sym) && lList.length < this.topLosersN) lList.push(x.sym);
      }
    }

    this.gainers = gList;
    this.losers = lList;

    const tags = new Map([[CORE_SYMBOL, 'CORE_BTC']]);
    const ordered = [CORE_SYMBOL];
    gList.forEach((s, idx) => {
      if (!ordered.includes(s)) ordered.push(s);
      tags.set(s, s === CORE_SYMBOL ? `CORE_BTC+GAINER_#${idx + 1}` : `GAINER_#${idx + 1}`);
    });
    lList.forEach((s, idx) => {
      if (!ordered.includes(s)) ordered.push(s);
      if (s === CORE_SYMBOL) tags.set(s, `CORE_BTC+LOSER_#${idx + 1}`);
      else if (!tags.has(s)) tags.set(s, `LOSER_#${idx + 1}`);
    });

    this.symbols = ordered;
    this.moverTags = tags;
    this.lastUniverseMs = now;
  }

  selectActiveScanSymbols(openSyms = new Set(), scanBatch = 10) {
    const must = [CORE_SYMBOL, ...Array.from(openSyms).filter((s) => s !== CORE_SYMBOL)];
    const scored = [];
    for (const s of this.symbols) {
      if (must.includes(s)) continue;
      const t = this.tickers.get(s) || {};
      const chg = Math.abs(toNum(t.mark_change_24h, 0));
      const turn = toNum(t.turnover_usd, 0);
      const spr = tickerSpreadBps(t) ?? 10;
      const vel = chg + Math.log10(Math.max(turn, 100)) * 2.5 - spr * 0.5;
      scored.push({ vel, s });
    }
    scored.sort((a, b) => b.vel - a.vel);
    const topCount = Math.max(4, scanBatch - 3);
    const topPicks = scored.slice(0, topCount).map((x) => x.s);
    const rest = scored.slice(topCount).map((x) => x.s);
    const rotPicks = [];
    if (rest.length) {
      const need = Math.max(0, scanBatch - topPicks.length);
      for (let i = 0; i < Math.min(need, rest.length); i++) {
        rotPicks.push(rest[this._scanCursor % rest.length]);
        this._scanCursor = (this._scanCursor + 1) % rest.length;
      }
    }
    return Array.from(new Set([...must, ...topPicks, ...rotPicks]));
  }
}

export class CandleCache {
  constructor(delta) {
    this.delta = delta;
    this.ttlMs = { '4h': 180000, '15m': 45000, '5m': 12000, '1m': 5000 };
    this.lookback = { '4h': 86400 * 20, '15m': 86400 * 3, '5m': 86400, '1m': 3600 };
    this.store = new Map();
  }

  async get(sym, res) {
    const key = `${sym}:${res}`;
    const hit = this.store.get(key);
    const now = Date.now();
    if (hit && (now - hit.ts) < (this.ttlMs[res] || 12000)) return hit.df;
    const df = await this.delta.getCandles(sym, res, this.lookback[res] || 86400);
    this.store.set(key, { ts: Date.now(), df });
    return df;
  }
}

// ===========================================================================
// Technical Indicators (Wilder ATR, RSI, EMA, Session VWAP, 1m & 4h)
// ===========================================================================
function closedOnly(df, res) {
  if (!df || !df.length) return [];
  const nowSec = Date.now() / 1000;
  return df.filter((r) => (r.time + RES_SEC[res]) <= nowSec);
}

function emaSeries(values, span) {
  if (!values.length) return [];
  const k = 2 / (span + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function wilderMean(values, period) {
  if (values.length < period) return [];
  const alpha = 1 / period;
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * alpha + out[i - 1] * (1 - alpha));
  }
  return out;
}

function computeTrueRange(bars) {
  return bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
}

function computeWilderRsi(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  const gains = [0];
  const losses = [0];
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains.push(diff > 0 ? diff : 0);
    losses.push(diff < 0 ? -diff : 0);
  }
  const avgG = wilderMean(gains, period);
  const avgL = wilderMean(losses, period);
  const g = avgG[avgG.length - 1];
  const l = Math.max(avgL[avgL.length - 1], 1e-12);
  return 100 - 100 / (1 + g / l);
}

export function computeH4Summary(df4h) {
  const out = { h4_htf: 'NA', h4_rsi: 50, h4_atr: 0, h4_trend_str: 0, h4_ready: false };
  if (!df4h || df4h.length < 25) return out;
  let d4 = closedOnly(df4h, '4h');
  if (d4.length < 22) d4 = df4h;
  const closes = d4.map((b) => b.close);
  const emaFast = emaSeries(closes, 12).at(-1);
  const emaSlow = emaSeries(closes, 26).at(-1);
  const atr4 = wilderMean(computeTrueRange(d4), 14).at(-1);
  if (!atr4 || atr4 <= 0) return out;
  const rsi4 = computeWilderRsi(closes, 14);
  out.h4_htf = emaFast >= emaSlow ? 'UP' : 'DOWN';
  out.h4_rsi = Number(rsi4.toFixed(1));
  out.h4_atr = Number(atr4.toFixed(6));
  out.h4_trend_str = Number((Math.abs(emaFast - emaSlow) / atr4).toFixed(2));
  out.h4_ready = true;
  return out;
}

export function computeIndicators(df5m, df1m = null, df4h = null) {
  if (!df5m || df5m.length < 30) return null;
  const px = df5m[df5m.length - 1].close;
  const formingTs = df5m[df5m.length - 1].time || 0;
  const d5 = closedOnly(df5m, '5m');
  if (d5.length < 50) return null;

  const closes = d5.map((b) => b.close);
  const ema21 = emaSeries(closes, 21).at(-1);
  const ema50 = emaSeries(closes, 50).at(-1);
  const atr = wilderMean(computeTrueRange(d5), 14).at(-1);
  if (!atr || atr <= 0) return null;

  const rsi = computeWilderRsi(closes, 14);
  const dayStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
  let sess = d5.filter((b) => b.time >= dayStart);
  if (sess.length < 12) sess = d5.slice(-48);
  let pvSum = 0;
  let vSum = 0;
  for (const b of sess) {
    const tp = (b.high + b.low + b.close) / 3;
    const v = b.volume > 0 ? b.volume : 1;
    pvSum += tp * v;
    vSum += v;
  }
  const vwap = pvSum / Math.max(vSum, 1e-9);

  const prev20 = d5.slice(-21, -1);
  const volAvg20 = prev20.reduce((acc, b) => acc + b.volume, 0) / Math.max(1, prev20.length);
  const volRatio = volAvg20 > 0 ? Number((d5[d5.length - 1].volume / volAvg20).toFixed(2)) : 1.0;

  const last20 = d5.slice(-20);
  const hi20 = Math.max(...last20.map((b) => b.high));
  const lo20 = Math.min(...last20.map((b) => b.low));

  const htf = ema21 >= ema50 ? 'UP' : 'DOWN';
  const distEma21Atr = Number(((px - ema21) / atr).toFixed(2));
  const distVwapAtr = Number(((px - vwap) / atr).toFixed(2));
  const trendStrength = Number((Math.abs(ema21 - ema50) / atr).toFixed(2));

  let m1Dir = 'MIXED';
  let wickBull = false;
  let wickBear = false;
  let atr1m = atr * 0.45;

  const d1 = df1m ? closedOnly(df1m, '1m') : [];
  if (d1.length >= 15) {
    const c1 = d1.map((b) => b.close);
    const m1Ema9 = emaSeries(c1, 9).at(-1);
    const a1 = wilderMean(computeTrueRange(d1), 10).at(-1);
    if (a1 && a1 > 0) atr1m = a1;
    const last = d1[d1.length - 1];
    const prev = d1[d1.length - 2];
    const rng = Math.max(last.high - last.low, 1e-12);
    const lowerWick = Math.min(last.open, last.close) - last.low;
    const upperWick = last.high - Math.max(last.open, last.close);
    wickBull = (lowerWick / rng) >= 0.38 && last.close >= last.open;
    wickBear = (upperWick / rng) >= 0.38 && last.close <= last.open;
    if (last.close >= m1Ema9 && (last.close > last.open || prev.close > prev.open)) m1Dir = 'UP';
    else if (last.close <= m1Ema9 && (last.close < last.open || prev.close < prev.open)) m1Dir = 'DOWN';
  }

  const h4 = computeH4Summary(df4h);
  const triggers = [];
  if (Math.abs(distVwapAtr) <= 1.25) triggers.push('VWAP');
  if (Math.abs(distEma21Atr) <= 1.25) triggers.push('EMA21');
  if (Math.abs(px - hi20) <= 0.9 * atr) triggers.push('HI20');
  if (Math.abs(px - lo20) <= 0.9 * atr) triggers.push('LO20');
  if (rsi <= 36 && (m1Dir === 'UP' || wickBull)) triggers.push('SWEEP_BULL');
  else if (rsi >= 64 && (m1Dir === 'DOWN' || wickBear)) triggers.push('SWEEP_BEAR');
  if (h4.h4_ready && h4.h4_htf === htf && h4.h4_trend_str >= 0.3) triggers.push('4H_WAVE');
  if (!triggers.length && trendStrength >= 0.1) triggers.push('TREND_FLOW');

  return {
    px, htf,
    vwap: Number(vwap.toFixed(6)),
    ema21: Number(ema21.toFixed(6)),
    hi20: Number(hi20.toFixed(6)),
    lo20: Number(lo20.toFixed(6)),
    atr: Number(atr.toFixed(6)),
    atr_1m: Number(atr1m.toFixed(6)),
    rsi: Number(rsi.toFixed(1)),
    vol_ratio: volRatio,
    dist_ema21_atr: distEma21Atr,
    dist_vwap_atr: distVwapAtr,
    trend_strength: trendStrength,
    m1_dir: m1Dir,
    wick_bull: wickBull,
    wick_bear: wickBear,
    candle_ts: formingTs,
    near_level: triggers.length > 0,
    triggers: triggers.length ? triggers.join('+') : 'NONE',
    ...h4,
  };
}

export function scoreCandidateEdge(ind, sp, ticker = null, moverTag = '') {
  let score = 38.0;
  const { htf, m1_dir: m1, rsi, dist_ema21_atr: dEma, dist_vwap_atr: dVwap } = ind;

  if (htf === 'UP' && ((-1.0 <= dEma && dEma <= 1.35) || Math.abs(dVwap) <= 1.35) && rsi >= 28 && rsi <= 75) {
    score += 18 + (m1 === 'UP' ? 14 : (m1 === 'MIXED' ? 8 : -6));
  } else if (htf === 'DOWN' && ((-1.35 <= dEma && dEma <= 1.0) || Math.abs(dVwap) <= 1.35) && rsi >= 25 && rsi <= 72) {
    score += 18 + (m1 === 'DOWN' ? 14 : (m1 === 'MIXED' ? 8 : -6));
  }

  if (ind.triggers.includes('HI20') && htf === 'UP' && rsi <= 76) {
    score = Math.max(score, 62 + Math.min(10, ind.vol_ratio * 4));
  }
  if (ind.triggers.includes('LO20') && htf === 'DOWN' && rsi >= 24) {
    score = Math.max(score, 62 + Math.min(10, ind.vol_ratio * 4));
  }
  if (ind.triggers.includes('SWEEP_BULL') || ind.triggers.includes('SWEEP_BEAR')) {
    score = Math.max(score, 61);
  }
  if (ind.triggers.includes('4H_WAVE')) score += 6;

  if (ticker) {
    const chg24 = Math.abs(toNum(ticker.mark_change_24h, 0));
    score += Math.min(6, chg24 * 0.25);
    const spr = tickerSpreadBps(ticker);
    if (spr !== null) score -= Math.max(0, spr - 10) * 0.4;
  }
  if (moverTag === 'CORE_BTC' || sp?.symbol === CORE_SYMBOL) score += 2;
  const rtFeeBps = (toNum(sp?.taker_fee, 0.0005) + toNum(sp?.maker_fee, 0.0002)) * 10000;
  score += Math.max(0, 6 - rtFeeBps * 0.5);
  return Number(score.toFixed(2));
}

// ===========================================================================
// 75% Capital Allocator (50% SCALP_10M + 25% SWING_4H + 25% Reserve)
// ===========================================================================
export class CapitalAllocator {
  constructor({ totalFraction = 0.75, scalpFraction = 0.50, swingFraction = 0.25, maxScalpPositions = 3, maxSwingPositions = 1 } = {}) {
    this.totalFraction = totalFraction;
    this.scalpFraction = scalpFraction;
    this.swingFraction = swingFraction;
    this.maxScalpPositions = maxScalpPositions;
    this.maxSwingPositions = maxSwingPositions;
  }

  static tradeMarginUsd(tr, specsMap) {
    const m = toNum(tr.Margin_USD, 0);
    if (m > 0) return m;
    const sym = String(tr.Symbol || CORE_SYMBOL).toUpperCase();
    const sp = specsMap instanceof Map ? specsMap.get(sym) : specsMap?.[sym];
    const cv = toNum(sp?.contract_value, 0.001);
    const entry = toNum(tr.Entry, 0);
    const qty = toNum(tr.Contracts, 1);
    const lev = Math.max(1, toNum(tr.Leverage, 10));
    return (entry * qty * cv) / lev;
  }

  snapshot(trades, specsMap, availPool) {
    const openTrades = trades.filter((t) => OPEN_STATUSES.has(t.Status));
    const scalpOpen = openTrades.filter((t) => normalizeSleeve(t.Sleeve) === 'SCALP_10M');
    const swingOpen = openTrades.filter((t) => normalizeSleeve(t.Sleeve) === 'SWING_4H');

    const usedScalp = scalpOpen.reduce((s, t) => s + CapitalAllocator.tradeMarginUsd(t, specsMap), 0);
    const usedSwing = swingOpen.reduce((s, t) => s + CapitalAllocator.tradeMarginUsd(t, specsMap), 0);
    const totalUsed = usedScalp + usedSwing;

    const totalCap = availPool * this.totalFraction;
    const scalpCap = availPool * this.scalpFraction;
    const swingCap = availPool * this.swingFraction;

    const freeTotal = Math.max(0, totalCap - totalUsed);
    const freeScalp = Math.min(freeTotal, Math.max(0, scalpCap - usedScalp));
    const freeSwing = Math.min(freeTotal, Math.max(0, swingCap - usedSwing));

    return {
      availPool, totalCap, scalpCap, swingCap,
      usedScalp, usedSwing, totalUsed,
      freeTotal, freeScalp, freeSwing,
      openScalpCount: scalpOpen.length,
      openSwingCount: swingOpen.length,
      scalpSlotsLeft: Math.max(0, this.maxScalpPositions - scalpOpen.length),
      swingSlotsLeft: Math.max(0, this.maxSwingPositions - swingOpen.length),
    };
  }
}

export function computeDualSleevePlan({
  act, sleeve, setup, entry, rawSl = 0, rawTp = 0,
  ind, sp, allocSnap,
  maxScalpLev = 25, maxSwingLev = 30,
  minRrScalp = 1.4, minRrSwing = 2.0,
  minScalpRoePct = 10.0, swingTargetRoePct = 200.0,
  hardStopRoePct = -26.0, conf = 7.0, turboMode = false, gstMult = 1.18,
}) {
  const slv = normalizeSleeve(sleeve);
  const { rsi, dist_ema21_atr: dEma, m1_dir: m1, atr, atr_1m: atr1m, htf } = ind;
  const tick = sp.tick_size;
  const cv = sp.contract_value;

  if (act === 'SHORT') {
    if (['A', 'B', 'D'].includes(setup) && (rsi < 24 || dEma < -1.85)) {
      return { plan: null, reason: `Blocked SHORT chasing oversold (RSI=${rsi}, dEMA=${dEma})` };
    }
    if (m1 === 'UP' && !ind.wick_bear && setup !== 'C') {
      return { plan: null, reason: 'Blocked SHORT against rising 1m momentum' };
    }
  } else if (act === 'LONG') {
    if (['A', 'B', 'D'].includes(setup) && (rsi > 76 || dEma > 1.85)) {
      return { plan: null, reason: `Blocked LONG chasing overbought (RSI=${rsi}, dEMA=${dEma})` };
    }
    if (m1 === 'DOWN' && !ind.wick_bull && setup !== 'C') {
      return { plan: null, reason: 'Blocked LONG against falling 1m momentum' };
    }
  } else {
    return { plan: null, reason: 'Not a trade' };
  }

  const counter = (act === 'LONG' && htf === 'DOWN') || (act === 'SHORT' && htf === 'UP');
  const minCounterConf = turboMode ? 6.5 : 7.0;
  if (counter && !(setup === 'C' && conf >= minCounterConf)) {
    return { plan: null, reason: `Counter-trend ${act} vs HTF ${htf} needs Setup C conf>=${minCounterConf}` };
  }

  let freeSleeveMargin;
  let slotsLeft;
  let levCap;
  let minRr;
  let targetRoe;

  if (slv === 'SWING_4H') {
    if (allocSnap.swingSlotsLeft <= 0) return { plan: null, reason: 'SWING_4H sleeve full' };
    if (ind.h4_ready && ((act === 'LONG' && ind.h4_htf !== 'UP') || (act === 'SHORT' && ind.h4_htf !== 'DOWN'))) {
      return { plan: null, reason: `SWING_4H blocked: ${act} opposes 4h HTF (${ind.h4_htf})` };
    }
    freeSleeveMargin = allocSnap.freeSwing;
    slotsLeft = allocSnap.swingSlotsLeft;
    levCap = Math.min(sp.max_leverage, maxSwingLev);
    minRr = minRrSwing;
    targetRoe = swingTargetRoePct;
  } else {
    if (allocSnap.scalpSlotsLeft <= 0) return { plan: null, reason: 'SCALP_10M sleeve full' };
    freeSleeveMargin = allocSnap.freeScalp;
    slotsLeft = allocSnap.scalpSlotsLeft;
    levCap = Math.min(sp.max_leverage, maxScalpLev);
    minRr = minRrScalp;
    targetRoe = Math.max(minScalpRoePct, 12.0);
  }

  if (freeSleeveMargin <= 0.05) return { plan: null, reason: `${slv} free margin exhausted` };

  const taker = sp.taker_fee * gstMult;
  const maker = sp.maker_fee * gstMult;
  const feePxStop = entry * (taker + taker);
  const feePxTp = entry * (taker + maker);
  const oneLotNotional = entry * cv;
  const minLotMargin = oneLotNotional * (sp.im_pct / 100);
  if (minLotMargin > freeSleeveMargin * 1.02) {
    return { plan: null, reason: `1-lot margin $${minLotMargin.toFixed(2)} > ${slv} free $${freeSleeveMargin.toFixed(2)}` };
  }

  let minStopDist;
  let maxStopDist;
  let defaultStopDist;
  if (slv === 'SWING_4H') {
    const h4Atr = toNum(ind.h4_atr, 0);
    const baseSw = h4Atr > 0 ? Math.max(0.55 * h4Atr, 1.8 * atr) : 2.0 * atr;
    minStopDist = Math.max(1.2 * atr, 2.2 * feePxStop, tick * 4);
    maxStopDist = Math.max(3.5 * atr, minStopDist * 1.6);
    defaultStopDist = Math.min(Math.max(baseSw, minStopDist), maxStopDist);
  } else {
    minStopDist = Math.max(1.05 * atr1m, 0.45 * atr, 2.2 * feePxStop, tick * 4);
    maxStopDist = Math.max(1.75 * atr, minStopDist * 1.3);
    defaultStopDist = Math.max(0.9 * atr, minStopDist);
  }

  let stopDist;
  if (rawSl > 0 && ((act === 'LONG' && rawSl < entry) || (act === 'SHORT' && rawSl > entry))) {
    stopDist = Math.min(Math.max(Math.abs(entry - rawSl), minStopDist), maxStopDist);
  } else {
    stopDist = Math.min(Math.max(defaultStopDist, minStopDist), maxStopDist);
  }

  const hardSlAbs = Math.abs(hardStopRoePct);
  const stopPctWithFee = (stopDist + feePxStop) / Math.max(entry, 1e-12);
  const levByHardSl = Math.floor((hardSlAbs / 100) / Math.max(stopPctWithFee, 1e-5));
  let targetLev = Math.round(Math.max(3, Math.min(levCap, Math.max(5, levByHardSl))));

  let estLiqDist = entry * Math.max(0.002, 1 / targetLev - sp.mm_pct / 100 - sp.taker_fee);
  let maxSafeSlDist = 0.58 * estLiqDist;
  if (stopDist > maxSafeSlDist) {
    if (minStopDist <= maxSafeSlDist) {
      stopDist = maxSafeSlDist;
    } else {
      const reqLev = Math.max(1, Math.floor(1 / ((minStopDist / (0.58 * entry)) + sp.mm_pct / 100 + sp.taker_fee)));
      targetLev = Math.max(1, Math.min(targetLev, reqLev));
      estLiqDist = entry * Math.max(0.002, 1 / targetLev - sp.mm_pct / 100 - sp.taker_fee);
      maxSafeSlDist = 0.58 * estLiqDist;
      if (minStopDist > maxSafeSlDist) {
        return { plan: null, reason: 'Volatility too wide for safe isolated liquidation distance' };
      }
      stopDist = Math.min(stopDist, maxSafeSlDist);
    }
  }

  const slotMarginBudget = freeSleeveMargin / Math.max(1, slotsLeft);
  let marginPerLot = oneLotNotional / Math.max(1, targetLev);
  let contracts = Math.floor(slotMarginBudget / Math.max(marginPerLot, 1e-9));
  if (contracts < 1) {
    if (marginPerLot <= freeSleeveMargin) {
      contracts = 1;
    } else if (minLotMargin <= freeSleeveMargin) {
      const neededLev = Math.ceil(oneLotNotional / Math.max(freeSleeveMargin * 0.95, 1e-9));
      if (neededLev <= Math.min(sp.max_leverage, Math.max(levCap, 35))) {
        targetLev = neededLev;
        marginPerLot = oneLotNotional / targetLev;
        contracts = 1;
      } else {
        return { plan: null, reason: `1 lot margin exceeds ${slv} budget` };
      }
    } else {
      return { plan: null, reason: `1 lot margin $${minLotMargin.toFixed(2)} > ${slv} free $${freeSleeveMargin.toFixed(2)}` };
    }
  }

  let actualMargin = contracts * marginPerLot;
  while (contracts > 1 && actualMargin > freeSleeveMargin) {
    contracts -= 1;
    actualMargin = contracts * marginPerLot;
  }

  const stopPrice = roundToTick(act === 'LONG' ? entry - stopDist : entry + stopDist, tick);
  stopDist = Math.abs(entry - stopPrice);
  if (stopDist <= 0) return { plan: null, reason: 'Invalid rounded SL' };

  const reqTpByRoe = entry * ((targetRoe / 100) / targetLev) + feePxTp;
  const reqTpByRr = minRr * (stopDist + feePxStop) + feePxTp;
  const reqTpDist = Math.max(reqTpByRoe, reqTpByRr);

  let tpDist;
  if (slv === 'SWING_4H') {
    tpDist = rawTp > 0 ? Math.max(Math.abs(rawTp - entry), reqTpByRoe) : reqTpByRoe;
    tpDist = Math.min(tpDist, reqTpByRoe * 1.25);
  } else {
    if (rawTp > 0 && ((act === 'LONG' && rawTp > entry) || (act === 'SHORT' && rawTp < entry))) {
      tpDist = Math.max(Math.abs(rawTp - entry), reqTpDist);
    } else {
      tpDist = Math.max(reqTpDist, 1.8 * stopDist + feePxTp);
    }
    const floorRoeTp = entry * ((minScalpRoePct / 100) / targetLev) + feePxTp;
    tpDist = Math.min(tpDist, Math.max(floorRoeTp * 1.25, reqTpDist, 3.8 * atr));
  }

  const tpPrice = roundToTick(act === 'LONG' ? entry + tpDist : entry - tpDist, tick, act === 'LONG' ? 'up' : 'down');
  tpDist = Math.abs(tpPrice - entry);
  const netRr = (tpDist - feePxTp) / (stopDist + feePxStop);
  if (netRr < minRr - 1e-6) {
    return { plan: null, reason: `Net R:R ${netRr.toFixed(2)} < ${minRr.toFixed(2)}` };
  }

  const expectedTpRoe = ((tpDist - feePxTp) / entry) * targetLev * 100;
  const expectedSlRoe = -((stopDist + feePxStop) / entry) * targetLev * 100;

  return {
    plan: {
      sleeve: slv,
      contracts,
      leverage: targetLev,
      margin_usd: Number(actualMargin.toFixed(4)),
      stop: stopPrice,
      tp: tpPrice,
      stop_dist: stopDist,
      tp_dist: tpDist,
      entry,
      net_rr: Number(netRr.toFixed(2)),
      expected_tp_roe: Number(expectedTpRoe.toFixed(1)),
      expected_sl_roe: Number(expectedSlRoe.toFixed(1)),
      fee_px_stop: feePxStop,
      fee_px_tp: feePxTp,
    },
    reason: 'OK',
  };
}

// ===========================================================================
// 10-Minute Pacing Engine & Trade Lifecycle Helpers
// ===========================================================================
export class TenMinutePacerWindow {
  constructor({ targetPct = 10.0, windowMin = 10, minTrades = 2, action = 'selective' } = {}) {
    this.targetPct = targetPct;
    this.winSec = Math.max(60, windowMin * 60);
    this.minTrades = Math.max(1, minTrades);
    this.action = action;
    this.winId = null;
    this.startTs = 0;
    this.baseEquity = 1;
    this.unrealStart = 0;
    this.hit = false;
    this.locked = false;
  }

  update(trades, indMap, specsMap, tickersMap, equityRef) {
    const nowSec = Date.now() / 1000;
    const wid = Math.floor(nowSec / this.winSec);
    let unreal = 0;
    for (const tr of trades) {
      if (!OPEN_STATUSES.has(tr.Status)) continue;
      const sym = String(tr.Symbol || '').toUpperCase();
      const sp = specsMap.get(sym);
      if (!sp) continue;
      const px = indMap.get(sym)?.px || toNum(tickersMap.get(sym)?.mark_price, 0);
      if (px > 0) {
        const move = String(tr.Side).toUpperCase() === 'LONG' ? (px - tr.Entry) : (tr.Entry - px);
        unreal += move * tr.Contracts * sp.contract_value - tr.Entry * tr.Contracts * sp.contract_value * sp.taker_fee * 2 * 1.18;
      }
    }

    const closed = trades.filter((t) => CLOSED_STATUSES.has(t.Status));
    if (wid !== this.winId) {
      this.winId = wid;
      this.startTs = wid * this.winSec;
      const realizedBefore = closed
        .filter((t) => toNum(t._closed_ts, 0) < this.startTs)
        .reduce((s, t) => s + toNum(t.Net_PnL, 0), 0);
      this.baseEquity = Math.max(equityRef + realizedBefore, 1);
      this.unrealStart = unreal;
      this.hit = false;
      this.locked = false;
    }

    const realizedSince = closed
      .filter((t) => toNum(t._closed_ts, 0) >= this.startTs)
      .reduce((s, t) => s + toNum(t.Net_PnL, 0), 0);
    const tradesOpened = trades.filter((t) => toNum(t._open_ts, 0) >= this.startTs).length;
    const tradesClosed = closed.filter((t) => toNum(t._closed_ts, 0) >= this.startTs).length;

    const lastUsd = realizedSince + unreal - this.unrealStart;
    const lastPct = (lastUsd / this.baseEquity) * 100;
    const remaining = Math.max(0, Math.floor(this.startTs + this.winSec - nowSec));

    if (!this.hit && lastPct >= this.targetPct && tradesOpened >= this.minTrades) {
      this.hit = true;
      if (this.action === 'lock') this.locked = true;
    }

    return {
      pct: lastPct,
      usd: lastUsd,
      tradesOpened,
      tradesClosed,
      minTrades: this.minTrades,
      hit: this.hit,
      locked: this.locked,
      turboMode: tradesOpened < this.minTrades,
      remaining,
    };
  }
}

export async function runLoss18Analysis({ tr, sym, ind, sp, roePct, allocSnap, router, maxDcaAdds = 1 }) {
  const side = String(tr.Side || '').toUpperCase();
  const dcaCount = toNum(tr._dca_count, 0);
  const sleeve = normalizeSleeve(tr.Sleeve);
  const qty = Math.max(1, Math.round(toNum(tr.Contracts, 1)));
  const addQty = Math.max(1, Math.round(qty * 0.5));
  const marginNow = CapitalAllocator.tradeMarginUsd(tr, new Map([[sym, sp]]));
  const estAddMargin = marginNow * (addQty / qty);
  const freeSleeve = sleeve === 'SWING_4H' ? allocSnap.freeSwing : allocSnap.freeScalp;
  const canAffordDca = dcaCount < maxDcaAdds && estAddMargin <= freeSleeve && estAddMargin <= allocSnap.freeTotal;

  const htfAgainst = (side === 'LONG' && ind.htf === 'DOWN') || (side === 'SHORT' && ind.htf === 'UP');
  const m1Against = (side === 'LONG' && ind.m1_dir === 'DOWN') || (side === 'SHORT' && ind.m1_dir === 'UP');
  const exhaustionOk = (side === 'LONG' && (ind.rsi <= 36 || ind.wick_bull || ind.m1_dir === 'UP'))
    || (side === 'SHORT' && (ind.rsi >= 64 || ind.wick_bear || ind.m1_dir === 'DOWN'));

  if (roePct <= -24.5) return { decision: 'SELL_CLOSE', reason: `Loss ${roePct.toFixed(1)}% near hard stop -> emergency cut` };
  if (!canAffordDca && htfAgainst && m1Against) {
    return { decision: 'SELL_CLOSE', reason: 'Cannot DCA and HTF+1m accelerating against position' };
  }

  const sysP = `You are an institutional Binance-style risk desk analyst managing a position at <= -18% ROE. Decide whether to BUY_MORE (DCA once at exhaustion), SELL_CLOSE (cut loss now), or HOLD (structure intact). If trend broke, strongly prefer SELL_CLOSE. Return ONLY valid JSON: {"decision":"BUY_MORE|SELL_CLOSE|HOLD","reason":"max 14 words"}`;
  const usrP = `SYM=${sym} SLEEVE=${sleeve} SIDE=${side} ENTRY=${tr.Entry} PX=${ind.px} ROE=${roePct.toFixed(1)}% DCA=${dcaCount}/${maxDcaAdds} CAN_AFFORD_DCA=${canAffordDca} HTF=${ind.htf} H4=${ind.h4_htf} M1=${ind.m1_dir} RSI=${ind.rsi} dEMA=${ind.dist_ema21_atr} VOL_R=${ind.vol_ratio}`;
  const res = await router.ask(sysP, usrP);
  const rawDec = String(res.decision || res.act || 'SELL_CLOSE').toUpperCase();
  const reason = String(res.reason || res.why || 'AI -18% review').slice(0, 100);

  if (rawDec.includes('BUY') || rawDec.includes('DCA') || rawDec.includes('ADD')) {
    if (canAffordDca && exhaustionOk && !(htfAgainst && m1Against && ind.vol_ratio >= 1.3)) {
      return { decision: 'BUY_MORE', reason };
    }
    if (htfAgainst && m1Against) return { decision: 'SELL_CLOSE', reason: 'DCA vetoed (trend broken) -> cut loss' };
    return { decision: 'HOLD', reason: 'DCA vetoed (waiting exhaustion or SL)' };
  }
  if (rawDec.includes('HOLD') && !(htfAgainst && m1Against && ind.vol_ratio >= 1.25)) {
    return { decision: 'HOLD', reason };
  }
  return { decision: 'SELL_CLOSE', reason };
}
