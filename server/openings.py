"""Ponder's full move distribution in a position, for the opening trainer."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel

import opponent


class PolicyBody(BaseModel):
    moves: list[str]
    level: int


def policy(model: Any, moves: list[str], level: int) -> list[dict[str, str | float]]:
    """Every legal move with the probability Ponder plays it, most likely first."""
    opponent.check_level(level)
    board, norm_moves = opponent.replay(moves)
    pos = opponent.make_position(board, norm_moves, level)
    predict_fn = getattr(model, "predict_policy", model.predict)
    pred = predict_fn(pos)

    legal = {m.uci() for m in board.legal_moves}
    raw = {m: max(0.0, float(p)) for m, p in pred.move_probs.items() if m in legal}
    total = sum(raw.values())
    if total <= 0:
        raise ValueError("model returned no probability mass on legal moves")
    return [
        {"uci": m, "p": round(p / total, 4)}
        for m, p in sorted(raw.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
