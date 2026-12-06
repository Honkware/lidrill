# Ponder as an opponent

## Rating-conditioned play

`server/opponent.py` runs `Ponder-51M` INT8 ONNX from [Ponder](https://github.com/Honkware/ponder) across ratings 600 to 2600 (with optional System-2 search via native Stockfish 19 when available). The level a player meets follows an Elo-style estimate updated after every game, separately for blitz, rapid and untimed games, and the next opponent is 50 above it (`src/maia.ts`).

## Human think times and resignations

Think time comes from Ponder's native `think_s` head, bounded by the game clock (`{base, inc, left}`) so Ponder never flags itself (capped at a quarter of `left` plus the increment, or 45s in untimed games). Ponder resigns after two consecutive turns with `resign_prob >= 0.70` from move 9 on, suppressed when the opponent is low on time.
