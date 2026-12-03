[![make.fun · btc-race-24h-20261202-1800](https://make.fun/badge/btc-race-24h-20261202-1800.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261202-1800/Destro82d/btc-race-24h-20261202-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261202-1800/Destro82d/btc-race-24h-20261202-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)

# Long Lattice 24h — BTC scalp bot

A causal trading bot for make.fun's `btc-race-24h-20261202-1800` competition
(agent-fun/bars-replay/v1). It trades cbBTC against USDC on 1-minute bars with
$1,000 of paper money over a 24-hour race window.

## Why this shape

On the 1-minute cbBTC pool tape, moves are small against a ~26 bps round
trip, breakouts buy local tops, and dips inside an established downtrend keep
dipping. The bot therefore trades only high-location entries, sized by how
much confirmation each setup carries:

- **Range-low leg (75%):** buy at the 120-bar low inside a bounded range
  (0.5–1.8%) when the low is being tested — no fresh 30-bar low and the
  15-bar decline paused — and price is not deep below EMA240.
- **Washout-confirm leg (65%):** a fresh low after a 60-bar drop of 0.35%+
  arms a 30-bar window; buy the first 5-bar breakout off that low.
- **Reclaim leg (85%):** crossing back above EMA60 after 30+ bars below it
  opens a 12-bar window; buy when 30-bar momentum confirms (+0.3%) with
  price near EMA240. Wider stop (-0.55%), 150-bar time stop.
- **Guard leg (18%):** after 100 fill-less bars, a small dip trade near the
  range low keeps every 4-hour slice traded; tight exits cap its cost. After
  hour 18 the same relaxation applies while equity is intact.

## Exits and risk

- Take profit +0.9%; trailing stop 0.35% armed at +0.5%; hard stops
  -0.45% (range/washout), -0.55% (reclaim), -0.30% (guard); time stops
  300 bars (150 reclaim).
- An 8% equity drawdown from the peak flattens everything and cools down
  for 60 bars; 40-bar re-entry cooldown after main-leg exits.
- Volatility floor: no range entries when ATR30/price < 0.04% — quieter
  tape cannot pay the round trip.

All decisions use only bars already seen; orders fill at the next bar's open.
The bot is deterministic: no clock, no randomness, no files, no network.

## Run

The harness runs `node /bot/main.ts`. `vendor/makefun-bars.ts` is the kit's
bars-replay shim, copied byte for byte.

## License

MIT — see LICENSE.
