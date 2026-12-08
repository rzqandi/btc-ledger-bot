# Strategy: patient trend-follower with a drawdown guard

## What the score rewards

Score = final BTC x (1 - worst drawdown). Both halves matter: earning the
trend and not giving it back. A bot that trades every 15-minute candle loses
to fees (0.3% per trade) and noise (per-bar stdev 0.3-0.5% on these assets),
while a bot that never trades scores exactly 1.0 but takes no prize, because
an entry needs at least one filled trade to be prize-eligible.

## The bot

One program, `main.ts`, reads one JSON candle line per asset per step on
stdin (ETH, SOL, RAY, quoted in BTC) and answers one JSON decision per line.
It keeps its own exact ledger mirror (BTC balance, quantities, pending
orders, all in BigInt pBTC) so it always knows its total holdings E.

1. **Trend filter (EMA 18/36).** Per asset, it tracks fast and slow EMAs of
   the close. It buys only when the fast EMA clears the slow EMA by 0.3%,
   the close is above the slow EMA, and the 12-bar momentum is above +0.2%.
   Warm-up is 36 steps, so the EMAs are meaningful before the first entry.
2. **Position size: 33% of total holdings per asset.** At most one position
   per asset; buys are checked against the real BTC balance minus buys still
   waiting to fill, so no order is ever rejected for insufficient funds.
3. **Patient exits.** Once in, it only exits on a real break: the fast EMA
   2% under the slow EMA, the close 2% under the slow EMA, or a 5% trailing
   give-back from the peak close since entry. Ordinary 15-minute noise does
   not shake it out.
4. **Portfolio drawdown guard.** It tracks peak total equity; if equity
   falls 5% from its peak it sells every position and takes no new entries
   for 12 steps. This caps the drawdown half of the score.
5. **No late entries.** No new buys in the last 8 steps (orders there would
   barely have time to pay).
6. **Eligibility trade.** If nothing has filled by step 240, it buys 20% of
   the asset with the best 12-bar momentum, so the entry always has at least
   one filled trade and stays prize-eligible.

## What it does not do

No randomness, no clock, no network, no look-ahead: every decision uses only
candles already sent. Two runs on the same data give byte-identical answers
(verified locally). Nothing is fitted to a single day: the parameters were
chosen on the dev window and checked on its two halves, on the time-reversed
window (alts falling against BTC), and on a detrended flat window; the chosen
set is near the top in up markets and stays above 0.96 in the reversed
down-market test, where plain buy-and-hold falls to about 0.88.

## Local results (dev window, 2026-12-01 to 2026-12-04, 288 steps)

Official kit grader (`grade-local --driver process`):

- Score: **1.049290047182 BTC** (final BTC x (1 - worst drawdown))
- Final BTC: **1.070200102382**
- Worst drawdown: **1.9538%**
- Trades: **3** (one 33% buy per asset, held to the end), 0 of 864 decisions
  rejected, fees 6184138702 pBTC
- Baselines on the same window: hold = 1.000000 (0 trades, not
  prize-eligible), kit momentum baseline = 0.620892 (440 trades),
  buy-and-hold 33% x 3 = 1.054376.
