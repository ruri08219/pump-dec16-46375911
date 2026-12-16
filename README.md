# pump-dec16-46375911

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ruri08219/pump-dec16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ruri08219/pump-dec16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Sixth Wind: a deterministic early-survivor momentum bot for make.fun's pump.fun 6h paper-sprint replay. It buys only bonding curves still pulling broad, buy-dominated inflow a thousand slots after creation (15+ distinct buyers in a 30-slot window, creator has not sold), adds into strength on +1.2% price steps up to 1.65 SOL per coin, and exits on structural triggers (creator sells, a 2 SOL whale sell, 25% stop/trailing stop, stall and time stops). At +70% with flow fading it banks half the position and rides the rest to a second bank at +120%, so a reversal keeps the banked half while a longer run still pays. Guardrail probes pace it toward 26 round-tripped coins, so a dead window bleeds only ~0.006-0.016 SOL of probe cost. Dev window: net +1.6040 SOL, ex-best-coin -0.0155, max drawdown 2.93%, 27 round trips.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=e2sxs7f4&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
