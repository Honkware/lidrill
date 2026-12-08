"""Ponder's full move distribution in a position, for openings and puzzle priors."""

from __future__ import annotations

from typing import Any

import chess
from pydantic import BaseModel

import opponent

MAX_PRIORS_LEVELS = 3


class PolicyBody(BaseModel):
    moves: list[str]
    level: int


class PriorsBody(BaseModel):
    fen: str
    levels: list[int]
    moves: list[str] | None = None


def _normalize_legal_probs(
    board: chess.Board,
    raw_probs: dict[str, Any],
) -> list[dict[str, str | float]]:
    legal = {m.uci() for m in board.legal_moves}
    raw = {m: max(0.0, float(p)) for m, p in raw_probs.items() if m in legal}
    total = sum(raw.values())
    if total <= 0:
        raise ValueError("model returned no probability mass on legal moves")
    return [
        {"uci": m, "p": round(p / total, 4)}
        for m, p in sorted(raw.items(), key=lambda kv: (-kv[1], kv[0]))
    ]


def policy(model: Any, moves: list[str], level: int) -> list[dict[str, str | float]]:
    """Every legal move with the probability Ponder plays it, most likely first."""
    opponent.check_level(level)
    board, norm_moves = opponent.replay(moves)
    pos = opponent.make_position(board, norm_moves, level)
    predict_fn = getattr(model, "predict_policy", model.predict)
    pred = predict_fn(pos)
    return _normalize_legal_probs(board, pred.move_probs)


def priors(
    model: Any,
    fen: str,
    levels: list[int],
    moves: list[str] | None = None,
) -> dict[str, list[dict[str, str | float]]]:
    """Normalized legal move distributions at one to three Elo levels for a position."""
    if not 1 <= len(levels) <= MAX_PRIORS_LEVELS:
        raise ValueError("levels must contain 1 to 3 entries")
    try:
        board = chess.Board(fen)
    except ValueError as e:
        raise ValueError("invalid fen") from e
    if board.is_game_over():
        raise ValueError("game is over")

    unique_levels: list[int] = []
    seen: set[int] = set()
    for lvl in levels:
        opponent.check_level(lvl)
        if lvl not in seen:
            seen.add(lvl)
            unique_levels.append(lvl)

    norm_moves: tuple[str, ...] = ()
    if moves and len(moves) <= opponent.MAX_PLIES:
        board_check = chess.Board()
        try:
            for u in moves:
                board_check.push_uci(u)
            legal_ep = board_check.ep_square if board_check.has_legal_en_passant() else None
            if (
                board_check.board_fen() == board.board_fen()
                and board_check.turn == board.turn
                and board_check.castling_rights == board.castling_rights
                and (
                    board_check.ep_square == board.ep_square
                    or (board.ep_square is None and legal_ep is None)
                )
            ):
                norm_moves = tuple(m.uci() for m in board_check.move_stack)
        except ValueError:
            # Partial or mismatched puzzle moves fall back to FEN-only inference.
            pass

    predict_fn = getattr(model, "predict_policy", model.predict)
    out: dict[str, list[dict[str, str | float]]] = {}
    for lvl in unique_levels:
        pos = opponent.make_position(board, norm_moves, lvl)
        pred = predict_fn(pos)
        out[str(lvl)] = _normalize_legal_probs(board, pred.move_probs)
    return out
