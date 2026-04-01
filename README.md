# Leader Pressure Index

Real-time Trump Pressure Index engine.

## Features
- **Hourly updates** at the top of every hour Eastern Time via cron
- Data sources:
  - S&P 500 (Yahoo Finance)
  - U.S. Treasury 3-month yield (FRED)
  - Inflation expectations (FRED 5y breakeven)
  - Gas price (EIA)
  - Approval rating (FiveThirtyEight)
- Computed score in 0-100
- **Interactive chart** showing historical pressure index over time
- Telegram alert on each update
- Public dashboard at `/` with real-time visualization
- REST endpoint: `/api/index`

## Setup
1. `npm install`
2. Create `.env` with:
   - `PORT=3000`
   - `TELEGRAM_BOT_TOKEN=<your-token>`
   - `TELEGRAM_CHAT_ID=<your-chat-id>`
   - `FRED_API_KEY=<your-fred-key>` (optional, but required for yields/inflation)
   - `EIA_API_KEY=<your-eia-key>` (optional, but recommended for gas prices)
   - `GEOPOLITICAL_TENSION=true|false`
   - `TRADE_WAR=true|false`
   - `ELECTION_SHOCK=true|false`
3. `npm start`
4. Open `http://localhost:3000` in your browser to see the dashboard with:
   - Current pressure index value and progress bar
   - **Interactive chart** showing historical trends
   - Color-coded pressure level (low/medium/high)
   - Trend analysis
   - Real-time data indicators
   - Historical table

## API
- GET `/api/index`: returns latest value and history.
- GET `/api/trigger`: run collection manually.

## GitHub Actions
- A scheduled workflow can run hourly and persist updated `data/history.json` back to the repository.
- Use `npm run collect` or `node src/index.js --collect-only` for a one-shot collection run in CI.

## Notes
- If any API is unavailable, system continues with available inputs and writes partial reading.
- If API keys are missing (FRED, EIA), the app enters scrape mode and pulls data from public HTML sources:
  - FRED series page scrape when FRED API key is absent or failing;
  - AAA gas price page scrape when EIA API key is absent or failing.
- Approval rating priority: `TRUMP_APPROVAL_OVERRIDE` env > 538 CSV (if available) > null.
- Each record now includes `timestampET` in America/New_York and latest index description.
- API `/api/index` includes `pressureLevel` (low/medium/high) and `trend` (`up`/`down`/`flat`) with explanation.
- `GEOPOLITICAL_TENSION`, `TRADE_WAR`, `ELECTION_SHOCK` are boolean flags (`true`/`false`) used as amplifiers in the index formula.
- Run in production behind reverse proxy (nginx) for HTTPS.

