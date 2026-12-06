# lidrill-server

The server tier's loopback backend (`docs/server-tier.md`).

- `app.py` - FastAPI sync store, one SQLite database per Lichess account at
  `$DATA_DIR/<username>.db`. Opaque row versions `{table, id, updatedAt,
  data}`; per-row conflict rule: newer `updatedAt` wins. Requires the
  `X-Lidrill-Key` shared secret on every endpoint; bind stays on 127.0.0.1 and
  the only doors from the internet are the lidrill Worker's `/api/sync/*`,
  `/api/ponder/*` (with `/api/maia/*` aliases) and `/api/evals/*` proxies. It
  also keeps the engine evals browsers share, in `$DATA_DIR/shared/evals.db`:
  `POST /evals/put` takes `{depth, moves, evals}` with one eval or `null` per
  move and stores them under the SHA-256 of `"<depth>:<moves joined by spaces>"`,
  filling gaps without replacing an eval it holds, and `POST /evals/get` takes
  `{keys}`, up to 500, and answers `{"found": {key: evals}}`.
- `analysis.py` + `analysis_daemon.py` - phase-2 analysis worker: native
  Stockfish 19 (multi-thread, one job at a time, `Nice=10`) judges pushed
  games with an exact port of the client's `analyze.ts`/`judge.ts`, writes
  the analyzed game back through the rows table, and clients pick it up on
  the next pull.
- `opponent.py` - `Honkware/ponder` ONNX inference (`ponder_51m_int8.onnx`,
  plus optional System-2 `ponder_51m_sys2_l128_3l.onnx` and
  `ponder_51m_hpd_l128_3l.json` using native Stockfish 19 via `STOCKFISH`).
  `POST /ponder/move` (alias `/maia/move`) takes `{moves, level, clock?}` for
  ratings 600-2600 and returns `{"move", "think"}` (using Ponder's native
  `think_s` prediction capped to avoid self-flagging) or `{"resign": true}`
  after two consecutive turns with `resign_prob >= 0.70` from move 9 on
  (suppressed when the opponent is low on time). `POST /ponder/draw` (alias
  `/maia/draw`) takes `{moves, level}` with the player to move and returns
  `{"accept": bool}` from Ponder's WDL head. `ponder[onnx]`
  (`requirements-ponder.txt`) is loaded lazily on first use or warmed at
  startup, so the sync store runs without it.
- `openings.py` - `POST /ponder/policy` (alias `/maia/policy`) takes
  `{moves, level}` and answers `{"moves": [{"uci", "p"}, ...]}`, every legal
  move sorted by Ponder's System-1 policy probability (no Stockfish search).
  The opening trainer builds its trees from them.
- `systemd/` - the three VM units (`lidrill-server`, `lidrill-tunnel`,
  `lidrill-analysis`).

## Run (VM)

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
LIDRILL_KEY=… DATA_DIR=/opt/lidrill/data .venv/bin/uvicorn app:app --host 127.0.0.1 --port 8010
```

The `/ponder/*` (and `/maia/*`) endpoints also need `requirements-ponder.txt`,
which installs `ponder[onnx]` on CPU via ONNX Runtime (no PyTorch), and
`STOCKFISH=/opt/lidrill/tools/stockfish-19` (set in
`server/systemd/lidrill-server.service`) for System-2 search.

## Run (local)

From the repo root, with the same venv, the key that is in `.dev.vars` and a
`DATA_DIR` you can write to (the default is the VM's `/opt/lidrill/data`):

```sh
LIDRILL_KEY=change-me-too DATA_DIR=/tmp/lidrill-data server/.venv/bin/python -m uvicorn app:app --app-dir server --port 8010
```

`bun run dev` then reports the backend as running.

## Test

```sh
.venv/bin/pip install pytest httpx
.venv/bin/pytest
```

The analysis tests script the engine (no Stockfish binary needed); app tests
use a throwaway `DATA_DIR` under this directory.
