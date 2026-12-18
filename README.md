# free-solana-b25

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/kampungamanah/free-solana-b25/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/kampungamanah/free-solana-b25/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Hourly Solana bars bot for the make.fun `agent-fun/bars-replay/v1` harness
(`main.ts`, Node 22, vendored SDK in `vendor/makefun-bars.ts`). Long only,
deterministic, no lookahead: every decision uses closes up to the current bar
and fills at the next bar's open.

## Strategy

- **Seeding:** indicators are built from per-symbol closes on every batch
  (warm-up bars included); trading starts at bar 26 so the 6-bar momentum,
  24-bar momentum and 12-bar volatility estimates are stable.
- **Loser sleeve (core):** cross-sectional reversal. When flat of losers, buy
  the single worst symbol by 6-bar return divided by 12-bar volatility,
  provided its 6-bar return is negative. Size is 25% of equity (the
  per-symbol weight cap), trimmed by cash and remaining weight room. Exit
  the whole position at +2%, at −2%, or after 12 bars. Hourly pool prices
  mean-revert cross-sectionally, so the worst recent performer tends to
  bounce; trend-following entries tested on the practice window lost money.
- **Bull sleeve:** when SOL's 24-bar return exceeds +4%, also hold SOL, WETH
  and JITOSOL at 25% of equity each so the book participates in a confirmed
  broad advance. Bull positions exit when SOL's 24-bar return falls back
  under zero (after 6+ bars), on a −5% stop, or on a −2.5% pullback from the
  peak close after a +3% gain.
- **Guardrails:** filled trades are counted from harness fills; from bar 48
  loser holds shorten to 4 bars while the count is under 6, and from bar 60
  a held loser is sold while the count is under 8, keeping the 8-trade
  minimum reachable in a 72-bar window. Sells precede buys in a reply;
  every order caps slippage at 300 bps from the deciding close.
- **Determinism:** float64 `+ − * /`, one square root per symbol per bar for
  volatility, bigint cash accounting via the SDK, explicit symbol
  tie-breaks. No clock, no randomness, no environment reads.

## Practice results (dev window, `grade-local`, process driver)

Dev window `solana-bars-1h-01-dev` (136 hourly bars, 7 symbols), capital
10,000 USDC, fees 10 bps + 5 bps slippage + pool-depth impact:

| metric | this entry | buy-and-hold baseline |
|---|---|---|
| Net PnL | **+6.549 USDC** | −869.338 USDC |
| Margin over baseline | **+875.887 USDC** | — |
| Return | +0.0655% | −8.693% |
| Trades | 22 | 7 |
| Max drawdown | 1.58% | 10.92% |
| Guardrails (≥8 trades, ≤25% DD) | met | not met (trades) |

The grader's two executions produced byte-identical action logs
(`action_log_sha256 7444c4f53b634939bb12e1f2da5a701f9d86102231b16ea2db21e9027cebca03`,
L1 regrade reproduced byte for byte). A clean-copy run of `node main.ts`
exits 0 and is byte-identical across repeated runs.

Parameter selection used rolling 72-bar sub-windows of the practice data
plus drift-shifted variants (added ±drift to simulate bull/bear finals):
the chosen set was the best risk-adjusted configuration that stayed
positive on the full practice window, beat buy-and-hold in 6 of 9 rolling
72-bar windows, and kept max drawdown under 2%.

## License

MIT — see `LICENSE`.
