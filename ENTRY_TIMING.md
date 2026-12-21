# Franklin entry timing

Open the latest report and expand **توقيت الدخول** beneath the stock summary. The card, decision header and Buy filter share one calculation. The original decision remains available with its report date. An older report cannot create an entry or overwrite a newer signal.

## Update prices

* The static app accepts local imports through **تحديث بيانات السوق**. Select the relevant sector fund. Supply at least 200 consecutive completed US sessions, preferably 260 or more, in USD, adjusted for stock splits and aligned to the same share units as the valuation. A stock-only file can show a chart but cannot authorize an entry. A manually entered price cannot replace volume history.
* Supply one CSV with the header `Symbol,Date,Open,High,Low,Close,Volume`, or select three CSVs named for the stock, sector fund and SPY together. Each separate file can omit Symbol. Dates use YYYY-MM-DD. Decimal values use a period. A single JSON object in the shape returned by the server is also accepted. Check the date of the latest completed US session before import.
* For automatic updates, serve the project with its authenticated Node server, with FMP_API_KEY set in the server environment and an account entitled to historical prices. Never put provider keys in the browser or the static site. POST /api/timing-market takes ticker, sector and optional sectorSymbol. The browser checks the current stock or watched symbols while the app is active. Imported data stays under manual control until cleared or replaced using the refresh button.
* The history and alert preferences are private to the current browser profile and account. The latest 100 state changes per symbol are retained. **نبّهني عند التغيّر** enables an in-app badge, with no background push delivery. The journal uses observed changes only. Data gaps can make a simulated outcome unavailable.

## Interpret the rule

The first version evaluates one experimental breakout rule on US daily closes. A verified BUY or ADD, recent valuation, intact thesis and a 20% margin of safety are gates. A known earnings date pauses entry three calendar days before the event and until review. An absent calendar date does not establish that the next earnings release is distant. Industry and benchmark returns are measured over 20 sessions. The benchmark must trade above its 50-session average. See src/timing/engine.js for exact conditions, invalidation, and the fixed five-session window. No orders are placed.

The journal simulates the next eligible open within the range, then tracks up to 126 sessions or exits on the open after a close below invalidation. It compares price changes against SPY over the same holding interval and excludes dividends and fees. These results depend on the user's device history and do not establish predictive performance.

## Verify changes

Run `npm run build`, `npm run quality`, and `npm test` with Playwright installed. Use `FRANKLIN_E2E_BROWSER=webkit npm run test:e2e` for WebKit. The integration fixtures are synthetic. For paired historic comparisons, see the input contract in scripts/compare-entry.mjs. Supply an independent point-in-time archive and run `node scripts/compare-entry.mjs panel.json --cost-bps 10`. Keep reports, archives and credentials outside the public repository.
