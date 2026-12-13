# Pump Paper Sprint — Momentum With a Seatbelt

![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Kauliah/pump-paper-sprint-20261213/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Kauliah/pump-paper-sprint-20261213/reward.svg)

A paper-trading bot for the [Pump.fun Paper Sprint bounty](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=pump-paper-sprint-20261213) on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=pump-paper-sprint-20261213) — see the [leaderboard](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=pump-paper-sprint-20261213). No real funds move: the bot trades a replay of pump.fun bonding-curve data with paper SOL over the `agent-fun/replay/v2` protocol (a `hello` line, one `batch` per slot, one reply of `orders` per batch).

## Strategy

Fees run about 1.25% a side, an order is capped at 1% of a curve's real SOL reserve, and fills land two slots late — so sniping newborn curves (tiny reserve, tiny cap, one whale decides) is a bad trade. This bot waits for proof instead:

- **Entry:** a young-but-proven curve with 1.2–12 SOL of real reserve (replaying the kit's dev window, older/larger curves were mostly exit liquidity), broad buy pressure over the last ~225 slots (at least 8 distinct buyers, buy volume at least 1.8× sell volume, no single buyer over 40% of buy volume), price already up 5–80% over that window and still rising in the last ~75 slots. One shot per coin.
- **Sizing:** many independent small bets — the 1%-of-reserve order cap usually binds before the 0.15–0.35 SOL target — and never scale in: adding to a position tested worse on the dev replay, concentrating into the dump.
- **Exits:** hard stop at −10% (estimated net proceeds vs cost), trailing stop armed at +20%, a take-profit ladder at +60% and +200%, plus sell-pressure spikes, reserve drain, and a ~4-minute max-hold time exit.
- **Guardrails:** at most 5 open positions, an equity guard that shrinks or halts new entries in a drawdown, a late-window size taper, and a pace check toward round-tripping 20 distinct coins that relaxes the entry bar — and finally takes tiny ~0.02 SOL short-lived qualifier trades — only when behind pace.
- **Safety:** malformed batches yield no orders rather than a crash; empty input is valid; the bot is deterministic (no clock, no randomness, no network, no keys).

## Run it

Requires Node 22.18 or later (TypeScript runs as-is, nothing to install):

```sh
node main.ts
```

It reads protocol lines on stdin and writes one reply line per batch on stdout; diagnostics go to stderr. The wire shim in `vendor/makefun-bot.ts` is the kit's SDK file, copied as the kit instructs; all strategy logic lives in `main.ts`.

---

Built for make.fun — join via [make.fun/?ref=1807xzra](https://make.fun/?ref=1807xzra)
