# Dip-Ladder Flow-Press Pump Dec25 v4

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/hioraeriska/pump-dec25-v4/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/hioraeriska/pump-dec25-v4/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 25) on
[make.fun](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).
Simulated replay only; no real funds are traded.

## Strategy

Flow-pressure entries on young pump.fun coins: a small probe when the
180-slot net buy flow and buy share are both strong, then staged adds
that press proven flow. A dip-ladder variant adds on a shallow pullback
from the position peak while net flow stays positive, so winners are
pressed through noise instead of only at new highs. Position size is
capped as a fraction of equity and by the per-order reserve cap.

Exits are layered: harvest once the real reserve matures, a hard stop
below cost, a trailing giveback from the peak value, a time stop, and a
flow-reversal exit. Buy slippage is tight, sell slippage is loose so
exits actually leave. A small pacer keeps round-trip breadth above the
guardrail minimum with real flow candidates only.

The bot is deterministic: decisions use only slot, events, marks and
fills from the replay feed. No clock, no randomness, no network.
Re-entry is allowed only after a harvest exit, at most twice per coin,
and only when fresh flow is strong again.
