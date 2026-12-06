# Delta AI Studio Bot v4.0

Autonomous Dual-Sleeve Crypto Perpetuals Terminal powered by **Google AI Studio (Gemini)** and **Delta Exchange**.

## Features
- **Zero-Server In-Browser Activation**: Connect only your API keys (`Google AI Studio GEMINI_API_KEY` + `Delta Exchange API Key & Secret`, plus optional `Groq` / `NVIDIA` failover keys). Keys stay strictly inside your browser (`sessionStorage` or optional `localStorage`) and sign Delta Exchange requests directly via Web Crypto HMAC-SHA256 from your own IP.
- **75% Capital Deployment (25% Untouched Reserve)**:
  - **50% `SCALP_10M`**: Up to 3 concurrent positions targeting `>= +10%` net ROE per trade.
  - **25% `SWING_4H`**: Evaluated on `4h` + `5m` + `1m` structure, held up to 4 hours, targeting `+200%` ROE.
- **Live 51-Pair Universe**: `BTCUSD` + live 24h **Top 25 Gainers** + **Top 25 Losers** filtered by liquidity and tight spreads.
- **10-Minute Pacing HUD**: Aims for `>= 2` trades and `>= +10%` return per 10-minute window with Turbo/Selective mode switching.
- **`-18%` ROE AI Deep-Analysis**: Automatically evaluates `BUY_MORE` (max 1 DCA at confirmed exhaustion) vs `SELL_CLOSE` (instant loss cut) before hitting the `-26%` hard stop.
- **Binance-Style Profit Ratchet**: Locks breakeven + fees at `+6%` ROE and trails winning moves automatically.

## Import into Google AI Studio
1. Open [Google AI Studio Build](https://aistudio.google.com/apps).
2. Click `+` -> **Import from GitHub** and select `narayanantanish-1005/delta-ai-studio-bot`.

## Optional Local Companion Server (Adds NVIDIA NIM Proxy)
```powershell
cd C:\Users\tanis\delta-ai-bot
python web_server.py
```
Then open `http://localhost:8080`.
