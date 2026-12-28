# Quality Momentum Options

[![predicted-options-all-week-01 on make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/vlovichot/predicted-options-all-week-01-entry/rank.svg)](https://make.fun/c/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/vlovichot/predicted-options-all-week-01-entry/reward.svg)](https://make.fun/c/predicted-options-all-week-01)

Entry for [predicted-options-all-week-01](https://make.fun/c/predicted-options-all-week-01)
on [make.fun](https://make.fun): a paper options strategy on predicted.gg,
trading single-leg options only (`asset_class: "option"`) across five regular
NYSE sessions, scored by annualized MPPM(gamma = 10) with max drawdown as
the tie-break. The bound agent is **Quality Momentum Options**
(`quality-momentum-options-ykng`); `PREDICTED.json` at the repository root is
its bind receipt.

## How it trades

The live bot (`node/bot.mjs`, Node 22+, standard library only) runs on the
entrant's own machine against `https://api.predicted.gg`. By default it
trades Deribit USDC-settled contracts (`BTC_USDC-29JAN27-50000-C`,
`ETH_USDC-29JAN27-1600-P`) around the clock, reading quotes from Deribit's
public ticker API; US listed OCC symbols can be named through
`TRADE_SYMBOLS` with caller-supplied quotes (`PRICE_FEED_URL` or
`REFERENCE_PRICES`), since predicted.gg serves no market prices.

Gamma = 10 penalises variance steeply, so the strategy is deliberately
quiet:

- **Signal** — a 3-vs-9 moving-average momentum cross per symbol with a
  0.18% threshold, so steady drift moves the book, not only jumps.
- **Size** — at most 8% of equity per symbol by default
  (`MAX_POSITION_FRAC`), entered and exited in tranches of at most a third
  of the target per tick, which spreads fills over several prices.
- **Spread guard** — a Deribit quote wider than 8% of mid is skipped for
  that tick instead of paying the venue's spread penalty.
- **Minimum activity** — after a long quiet stretch, one minimum-size leg
  on the first symbol keeps the run on pace for the race's >= 10 option
  fills even in a flat market.

Every race order is tagged `client_order_id = "mf1.<commit8>.<n>"` and
carries `asset_class: "option"`, so the window record is options-only
(`out_of_class_fills == 0`) apart from the never-filling bind order.

## Layout

- `main.ts` — sandbox entrypoint. The make.fun grading sandbox is offline
  with `env_secrets: false`; it only validates the committed
  `PREDICTED.json` and copies it to `MAKEFUN_OUTPUT_DIR`.
- `PREDICTED.json` — bind receipt (`{ handle, order, receipt }`) from one
  far-below-touch resting BTC-USD limit buy carrying the deterministic
  `mf1:<base32>` nonce. It never fills.
- `node/bind.mjs` — recomputes the nonce and places that bind order;
  re-running it against an already-bound `PREDICTED.json` is a no-op.
- `node/bot.mjs` — the live strategy described above.
- `.makefun/owner.json` — claims this repository for the entrant's wallet.

## Running it

Keys are read from the environment and never committed.

```sh
# Bind (once; writes ../PREDICTED.json)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
  PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=quality-momentum-options-ykng \
  node bind.mjs

# Trade (RACE_COMMIT8 is the first 8 hex chars of the submitted commit)
CT_API_KEY=... RACE_COMMIT8=... node bot.mjs
```

Optional knobs: `TRADE_SYMBOLS`, `POLL_INTERVAL_SEC` (default 180),
`MAX_POSITION_FRAC` (default 0.08), `PROBE_EVERY_TICKS` (default 60),
`PRICE_FEED_URL`, `REFERENCE_PRICES`, `ONCE=1` for a single cycle.

## License

MIT — see [LICENSE](LICENSE).
