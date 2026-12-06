"""Honkware/ponder ONNX opponent at a chosen rating.

Ponder takes both players' Elo ratings, move history, and clock state
directly, so levels 600 to 2600 pass through without an external calibration
table. ponder and onnxruntime are imported only when the first move or policy is
requested, keeping the sync service and tests free of ONNX dependencies.

Replays use python-chess so king-takes-rook castling from the browser (e1h1)
normalizes to standard UCI (e1g1) before entering Ponder.
"""

from __future__ import annotations

import logging
import math
import os
import random
import shutil
import threading
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

import chess

log = logging.getLogger("lidrill.opponent")

MIN_LEVEL, MAX_LEVEL = 600, 2600
MAX_PLIES = 600

DEFAULT_TEMPERATURE = 1.0
DEFAULT_TOP_P = 0.95

THINK_FLOOR = 0.4
UNHURRIED_CEILING = 35.0
# Untimed games default to a relaxed 10+0 clock and cap think time at the ceiling.
UNHURRIED = {"base": 600.0, "inc": 0.0, "left": 600.0}

RESIGN_MIN_PLY = 24
RESIGN_THRESHOLD = 0.70
RESIGN_TURNS = 2
OPP_FLAG_S = 10.0

DRAW_MIN_MOVE = 15
DRAW_MARGIN = 0.05

DEFAULT_REPO = "Honkware/ponder-51m"
DEFAULT_SYS1 = "ponder_51m_int8.onnx"
DEFAULT_SYS2 = "ponder_51m_sys2_l128_3l.onnx"
DEFAULT_HPD = "ponder_51m_hpd_l128_3l.json"


@dataclass(frozen=True, slots=True)
class Position:
    fen: str
    moves: tuple[str, ...]
    level: int
    tc_base: int
    tc_inc: int
    self_clock: float
    opp_clock: float


def replay(moves: list[str]) -> tuple[chess.Board, tuple[str, ...]]:
    if len(moves) > MAX_PLIES:
        raise ValueError("game too long")
    board = chess.Board()
    for uci in moves:
        board.push_uci(uci)  # ValueError on illegal UCI
    if board.is_game_over():
        raise ValueError("game is over")
    return board, tuple(m.uci() for m in board.move_stack)


def check_level(level: int) -> None:
    if not MIN_LEVEL <= level <= MAX_LEVEL:
        raise ValueError(f"level {level} is outside {MIN_LEVEL} to {MAX_LEVEL}")


def check_clock(clock: dict[str, float] | None) -> None:
    if clock is None:
        return
    keys = set(clock)
    if not {"base", "inc", "left"} <= keys or not keys <= {"base", "inc", "left", "oppLeft"}:
        raise ValueError("clock needs base, inc and left")
    if clock["base"] <= 0 or clock["inc"] < 0 or clock["left"] < 0 or clock.get("oppLeft", 0.0) < 0:
        raise ValueError("clock base must be positive, inc and left not negative")


def make_position(
    board: chess.Board,
    norm_moves: tuple[str, ...],
    level: int,
    clock: dict[str, float] | None = None,
) -> Position:
    c = clock or UNHURRIED
    opp_clock = float(c["oppLeft"]) if "oppLeft" in c else float(c["left"])
    return Position(
        fen=board.fen(),
        moves=norm_moves,
        level=int(level),
        tc_base=max(1, int(round(c["base"]))),
        tc_inc=int(round(c["inc"])),
        self_clock=float(c["left"]),
        opp_clock=opp_clock,
    )


class Opponent:
    def __init__(self) -> None:
        from ponder.engine import PonderEngine
        from ponder.schema import EvalPosition

        self._eval_pos_cls = EvalPosition
        repo = os.environ.get("PONDER_REPO", DEFAULT_REPO)
        sys1_file = os.environ.get("PONDER_SYS1_FILE", DEFAULT_SYS1)
        sys2_file = os.environ.get("PONDER_SYS2_FILE", DEFAULT_SYS2)
        hpd_file = os.environ.get("PONDER_HPD_FILE", DEFAULT_HPD)
        threads = max(1, int(os.environ.get("PONDER_THREADS", "2")))
        use_sys2 = os.environ.get("PONDER_SYS2", "1") != "0"

        sf_env = os.environ.get("PONDER_STOCKFISH") or os.environ.get("STOCKFISH")
        sf_path: str | None = None
        if sf_env:
            sf_path = sf_env if os.path.exists(sf_env) else shutil.which(sf_env)
        if not sf_path:
            sf_path = shutil.which("stockfish")
        has_sf = bool(sf_path and os.path.exists(sf_path))

        self.policy_sys2 = os.environ.get("PONDER_POLICY_SYS2", "0") == "1"
        self.engine = PonderEngine.from_onnx(
            repo_id=repo,
            sys1_file=sys1_file,
            sys2_file=sys2_file if (use_sys2 and has_sf) else None,
            hpd_file=hpd_file if (use_sys2 and has_sf) else None,
            stockfish_path=sf_path if (use_sys2 and has_sf) else None,
            keep_horizons=(True, True, True, False),
            threads=threads,
        )
        self._sys1 = getattr(self.engine.adapter, "base_adapter", self.engine.adapter)
        self._lock = threading.Lock()
        log.info("Loaded Ponder model %s/%s (sys2=%s)", repo, sys1_file, bool(use_sys2 and has_sf))

    def _to_eval(self, pos: Position) -> Any:
        return self._eval_pos_cls.from_fen(
            fen=pos.fen,
            moves_prefix=pos.moves,
            self_elo=pos.level,
            opp_elo=pos.level,
            tc_base=pos.tc_base,
            tc_inc=pos.tc_inc,
            self_clock_before=pos.self_clock,
            opp_clock_before=pos.opp_clock,
        )

    def predict(self, pos: Position) -> Any:
        ep = self._to_eval(pos)
        with self._lock:
            return self.engine.predict(ep)

    def predict_policy(self, pos: Position) -> Any:
        ep = self._to_eval(pos)
        with self._lock:
            if self.policy_sys2:
                return self.engine.predict(ep)
            return self._sys1.predict(ep)


@lru_cache(maxsize=1)
def model() -> Opponent:
    return Opponent()


def sample(
    move_probs: dict[str, float],
    rng: random.Random,
    temperature: float = DEFAULT_TEMPERATURE,
    top_p: float = DEFAULT_TOP_P,
) -> str:
    if not move_probs:
        raise ValueError("move_probs must not be empty")
    ordered = sorted(move_probs.items(), key=lambda kv: (-kv[1], kv[0]))
    if temperature <= 1e-6 or len(ordered) == 1:
        return ordered[0][0]

    moves = [m for m, _ in ordered]
    raw = [max(float(p), 1e-12) for _, p in ordered]
    if abs(temperature - 1.0) > 1e-6:
        scaled = [math.log(p) / temperature for p in raw]
        top = max(scaled)
        weights = [math.exp(x - top) for x in scaled]
    else:
        weights = raw
    total = sum(weights)
    probs = [w / total for w in weights]

    if 0.0 < top_p < 1.0:
        cum = 0.0
        cutoff = len(probs)
        for i, p in enumerate(probs):
            cum += p
            if cum >= top_p:
                cutoff = i + 1
                break
        cutoff = max(1, cutoff)
        moves = moves[:cutoff]
        probs = probs[:cutoff]

    return rng.choices(moves, probs)[0]


def cap(clock: dict[str, float] | None) -> float:
    """Longest think allowed so timed moves keep at least three quarters of the remaining clock."""
    return UNHURRIED_CEILING if clock is None else clock["left"] / 4 + clock["inc"]


def clamp_think(pred_think_s: float | None, clock: dict[str, float] | None) -> float:
    hi = cap(clock)
    raw = 0.0 if pred_think_s is None else max(0.0, float(pred_think_s))
    t = min(max(raw, min(THINK_FLOOR, hi)), hi)
    return math.floor(t * 10) / 10


def resigns(
    opp: Any,
    norm_moves: tuple[str, ...],
    pred: Any,
    level: int,
    clock: dict[str, float] | None,
) -> bool:
    """True when Ponder has met the resign threshold across consecutive turns."""
    if len(norm_moves) < RESIGN_MIN_PLY:
        return False
    resign_prob = getattr(pred, "resign_prob", None)
    if resign_prob is None or resign_prob < RESIGN_THRESHOLD:
        return False
    if clock is not None and "oppLeft" in clock and clock["inc"] == 0 and clock["oppLeft"] < OPP_FLAG_S:
        return False

    # Check earlier turns only after the current position crosses the threshold,
    # keeping normal moves at one forward pass.
    step_moves = norm_moves
    for _ in range(RESIGN_TURNS - 1):
        if len(step_moves) < 2:
            return False
        step_moves = step_moves[:-2]
        prev_board = chess.Board()
        for uci in step_moves:
            prev_board.push_uci(uci)
        prev_pos = make_position(prev_board, step_moves, level, clock)
        prev_pred = opp.predict(prev_pos)
        prev_prob = getattr(prev_pred, "resign_prob", None)
        if prev_prob is None or prev_prob < RESIGN_THRESHOLD:
            return False
    return True


def move(
    opp: Any,
    moves: list[str],
    level: int,
    rng: random.Random = random,
    clock: dict[str, float] | None = None,
) -> dict[str, str | float | bool]:
    """Ponder's move and predicted think time in seconds, or {"resign": True}."""
    check_level(level)
    check_clock(clock)
    board, norm_moves = replay(moves)
    pos = make_position(board, norm_moves, level, clock)
    pred = opp.predict(pos)
    if resigns(opp, norm_moves, pred, level, clock):
        return {"resign": True}
    uci = sample(pred.move_probs, rng)
    return {"move": uci, "think": clamp_think(getattr(pred, "think_s", None), clock)}


def draw(opp: Any, moves: list[str], level: int) -> dict[str, bool]:
    """Whether Ponder accepts a draw offered on the player's turn."""
    check_level(level)
    board, norm_moves = replay(moves)
    pos = make_position(board, norm_moves, level)
    pred = opp.predict(pos)
    # Ponder's WDL is (win, draw, loss) for the side to move (here, the player).
    wdl = getattr(pred, "wdl", None)
    mine = 0.5 if wdl is None else 1.0 - (float(wdl[0]) + 0.5 * float(wdl[1]))
    return {"accept": board.fullmove_number >= DRAW_MIN_MOVE and mine <= 0.5 + DRAW_MARGIN}
