# Stock LSTM Forecaster

One notebook: give it an **array of tickers**, and for each one it pulls daily prices from
several internet sources, cross-checks them, trains its own 2-stack LSTM with early stopping,
draws its own charts, and prints a BUY / HOLD / SELL call for the next days, week and month.
The last section lines every ticker up on the same axes.

## Run it

```
pip install -r requirements.txt
jupyter notebook stock_lstm_forecaster.ipynb
```

Or double-click `Start Forecaster.bat`.

Edit the `TICKERS` list in the **Configuration** cell, then `Kernel > Restart & Run All`.
The default array is `["RELIANCE.NS", "TCS.NS", "AAPL", "D05.SI", "CPALL.BK"]` - one Indian
large-cap pair, a US mega-cap, DBS for Singapore and CP All for Thailand.

Or run it without opening the notebook at all:

```
set LSTM_TICKERS=RELIANCE.NS,TCS.NS,AAPL
python -m nbconvert --to notebook --execute --inplace stock_lstm_forecaster.ipynb
```

`LSTM_TICKER` still works for a single symbol. Either variable replaces the default array
wholesale - nothing is merged with it.

| Market | Symbol form | Examples |
|---|---|---|
| US equity / index | plain | `AAPL`, `SPY`, `^GSPC` |
| India NSE | `.NS` | `RELIANCE.NS`, `TCS.NS`, `^NSEI` |
| India BSE | `.BO` | `TCS.BO` |
| Singapore | `.SI` | `D05.SI`, `Z74.SI` |
| Thailand | `.BK` | `CPALL.BK`, `AOT.BK` |
| Europe / Japan | exchange suffix | `HSBA.L`, `SAP.DE`, `7203.T` |

## What each section is responsible for

1. **Sources** - Yahoo through two doors (the library and the raw chart endpoint), Stooq,
   Alpha Vantage, called once per ticker. A source that refuses is reported as refusing.
2. **Reconciliation** - pairwise close-price divergence, all-time and last-126-session, per
   ticker. A donor feed may only supply dates the primary is missing, and only after being
   rescaled onto the primary's adjustment basis.
3. **Features** - 18 no-lookahead columns from OHLCV. Targets are the returns 1, 5 and 21
   sessions ahead, so a model never sees the bar it is asked about.
4. **Epochs** - each ticker trains to `MAX_EPOCHS` with
   `EarlyStopping(patience, restore_best_weights)` on validation loss, so each gets its own
   stopping point. The audit names the undertrained end, the chosen epoch and the overtrained
   end of that ticker's curve, and says out loud when the answer is degenerate.
5. **Per-ticker visuals** - sections 7 to 10 re-walk the array and print, for each symbol in
   turn: its source profile and divergence, its price/volatility/RSI frame, its learning
   curve, its test-block scores and backtest, and its rolled-forward forecast with bands.
   Nothing in one ticker's figure comes from another ticker's numbers.
6. **Comparison** - section 11 puts the whole array in one table, plots every forecast path
   in **percent from each symbol's own last close** (a 3% move on a 1,400-rupee stock and a
   3% move on a 25-dollar stock are the same decision, their price axes are not), and bars
   each horizon's call against the cost line.
7. **Expected range** - section 12 answers "how high and how low can this go inside the
   window" per ticker: where the central path peaks and troughs and on which date, plus the
   ceiling and floor of the uncertainty band at the configured `Z` and again at 95%. Those
   are endpoint bands, not first-passage bands - a path can touch a level mid-window and come
   back, so the extremes get visited more often than the coverage name suggests.
8. **Recommendation** - the 1-session head rolled forward bar by bar, cross-checked against
   the direct 5 and 21-session heads, with a verdict that must clear `ROUND_TRIP_COST_PCT` on
   both the point estimate and the noise band.

## A ticker that fails does not stop the run

If a symbol cannot be fetched or fitted, it is named in the summary table with its reason,
left out of the charts, and the loop moves on. The **first** entry is the exception: if it
fails, the notebook raises, because that is far more likely to be a dead network or a broken
cell than one bad symbol.

## Cost of a run

Sequential LSTM on CPU: roughly 3-4 seconds per epoch, per ticker. The default five-ticker
array with `MAX_EPOCHS=200` and `PATIENCE=20` is a 10-20 minute notebook. To try the array
cheaply first:

```
set LSTM_MAX_EPOCHS=25 && set LSTM_PATIENCE=8 && set LSTM_TICKERS=RELIANCE.NS,D05.SI
```

## Set these before trusting the output

- `ROUND_TRIP_COST_PCT` - one number applied to every ticker. The placeholder 0.35% is a
  typical Indian delivery round trip; a zero-commission US broker is nearer 0.05, and Thailand
  and Singapore have their own stamp and fee schedules. Every verdict depends on it, so for a
  mixed-market array this knob is a compromise until you give each market its own number.
- `Z` - 1.0 gives a 68% band. 1.64 gives 90% and far fewer BUY/SELL calls.
- `SEED` - shared across tickers so the curves are comparable. Re-run with a different seed;
  if a call flips, the call was noise.

## Outputs

Per ticker: `artifacts/<TICKER>_lstm.keras`, `<TICKER>_prices.csv`, `<TICKER>_forecast.csv`,
`<TICKER>_recommendation.csv`. For the array: `artifacts/all_tickers_forecast_paths.csv`
(one long table, every symbol's projected sessions), `artifacts/all_tickers_summary.csv`
(the comparison table, failures included) and `artifacts/all_tickers_range.csv` (peak, trough,
ceiling and floor inside each forecast window).

## Honest limits

Daily equity returns are close to efficient-market noise. Out-of-sample directional accuracy
in the 48-53% range is the normal result, and the notebook reports HOLD when it gets it.
These are independent models, not a portfolio model: nothing here knows that two entries are
the same company on two exchanges, or that five large-caps move together on one index day.
Prices only: no earnings, guidance, order book, news or macro calendar - the things that
actually move a month. The 21-session band is about 4.6x wider than the 1-session band while
the signal does not grow at all. Not investment advice.
