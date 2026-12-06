"""Opponent behavior against a scripted Ponder predictor (no ONNX weights needed)."""

import os
import random
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

os.environ["DATA_DIR"] = os.path.join(os.path.dirname(__file__), ".test-data")
os.environ["LIDRILL_KEY"] = "test-key"

import opponent  # noqa: E402
from app import app  # noqa: E402

KEY = {"headers": {"x-lidrill-key": "test-key"}}
CLIENT = TestClient(app)


@dataclass
class FakePred:
    move_probs: dict[str, float]
    wdl: tuple[float, float, float] = (0.33, 0.34, 0.33)
    think_s: float | None = 3.2
    resign_prob: float | None = 0.0


class FakePonder:
    def __init__(
        self,
        move_probs=None,
        *,
        wdl=(0.33, 0.34, 0.33),
        think_s=3.2,
        resign_prob=0.0,
    ):
        self.move_probs = {"e2e4": 1.0} if move_probs is None else move_probs
        self.wdl = wdl
        self.think_s = think_s
        self.resign_prob = resign_prob
        self.asked: list[opponent.Position] = []

    def predict(self, pos: opponent.Position) -> FakePred:
        self.asked.append(pos)
        probs = self.move_probs(pos) if callable(self.move_probs) else self.move_probs
        wdl = self.wdl(pos) if callable(self.wdl) else self.wdl
        think = self.think_s(pos) if callable(self.think_s) else self.think_s
        resign = self.resign_prob(pos) if callable(self.resign_prob) else self.resign_prob
        return FakePred(move_probs=probs, wdl=wdl, think_s=think, resign_prob=resign)


def legal_game(plies: int) -> list[str]:
    rng = random.Random(0)
    board, _ = opponent.replay([])
    while len(board.move_stack) < plies:
        board.push(rng.choice(sorted(board.legal_moves, key=str)))
        if board.is_game_over():
            board.pop()
    return [m.uci() for m in board.move_stack]


def test_levels_cover_600_to_2600_and_refuse_outside():
    fake = FakePonder()
    for level in (600, 1500, 2600):
        res = opponent.move(fake, [], level, random.Random(1))
        assert res["move"] == "e2e4"
        assert fake.asked[-1].level == level
    for bad in (590, 2610, 2800):
        with pytest.raises(ValueError):
            opponent.move(fake, [], bad)


def test_castling_from_browser_normalizes_to_standard_uci():
    moves = "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1h1".split()
    board, norm_moves = opponent.replay(moves)
    assert norm_moves[-1] == "e1g1"
    assert board.fen().startswith("r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1 b kq")
    fake = FakePonder({"d7d6": 1.0})
    opponent.move(fake, moves, 1800, random.Random(2))
    assert fake.asked[0].moves[-1] == "e1g1"


def test_illegal_move_and_finished_game_are_refused():
    with pytest.raises(ValueError):
        opponent.replay(["e2e5"])
    with pytest.raises(ValueError):
        opponent.replay("f2f3 e7e5 g2g4 d8h4".split())


def test_sampling_seed_temperature_and_top_p_cutoff():
    probs = {"e2e4": 0.55, "d2d4": 0.30, "c2c4": 0.15}
    fake = FakePonder(probs)
    assert opponent.move(fake, [], 1500, random.Random(7)) == opponent.move(fake, [], 1500, random.Random(7))

    assert opponent.sample(probs, random.Random(1), temperature=0.0) == "e2e4"
    cold = [opponent.sample(probs, random.Random(i), temperature=0.05) for i in range(100)]
    assert cold.count("e2e4") == 100

    # top_p=0.80 stops after d2d4 (0.55 + 0.30 = 0.85 >= 0.80), dropping c2c4.
    nucleus = [opponent.sample(probs, random.Random(i), top_p=0.80) for i in range(200)]
    assert "c2c4" not in nucleus
    assert "e2e4" in nucleus and "d2d4" in nucleus


def test_think_clamped_on_and_off_clock_and_bad_clock_refused():
    fake = FakePonder({"g8f6": 1.0}, think_s=50.0)
    assert opponent.move(fake, ["d2d4"], 1500, random.Random(1))["think"] == opponent.UNHURRIED_CEILING

    tiny = FakePonder({"g8f6": 1.0}, think_s=0.0)
    assert opponent.move(tiny, ["d2d4"], 1500, random.Random(1))["think"] == opponent.THINK_FLOOR

    clock = {"base": 180.0, "inc": 2.0, "left": 8.0, "oppLeft": 14.0}
    out = opponent.move(fake, ["d2d4"], 1500, random.Random(1), clock=clock)
    assert out["think"] <= 8.0 / 4.0 + 2.0
    assert fake.asked[-1].opp_clock == 14.0

    for bad in (
        {"base": 180, "inc": 2},
        {"base": 180, "inc": 2, "left": 5, "extra": 1},
        {"base": 180, "inc": 2, "left": -1},
        {"base": 180, "inc": 2, "left": 5, "oppLeft": -1},
        {"base": 0, "inc": 0, "left": 5},
    ):
        with pytest.raises(ValueError):
            opponent.move(fake, ["d2d4"], 1500, clock=bad)


def test_resignation_requires_min_ply_two_turns_and_no_opp_flag_pressure():
    early = legal_game(opponent.RESIGN_MIN_PLY - 1)
    assert "move" in opponent.move(FakePonder({"a7a6": 1.0}, resign_prob=0.95), early, 1500, random.Random(1))

    # Playable position takes one forward pass.
    moves = legal_game(opponent.RESIGN_MIN_PLY)
    playable = FakePonder({"a2a3": 1.0}, resign_prob=0.10)
    opponent.move(playable, moves, 1500, random.Random(1))
    assert len(playable.asked) == 1

    # Single bad turn is not enough to resign.
    one_turn = FakePonder(
        {"a2a3": 1.0},
        resign_prob=lambda pos: 0.85 if len(pos.moves) == len(moves) else 0.40,
    )
    assert "move" in opponent.move(one_turn, moves, 1500, random.Random(1))
    assert len(one_turn.asked) == 2

    # Consecutive turns above threshold resigns.
    lost = FakePonder({"a2a3": 1.0}, resign_prob=0.80)
    assert opponent.move(lost, moves, 1500, random.Random(1)) == {"resign": True}

    # Opponent in flag scramble without increment suppresses resignation.
    scrambling = {"base": 180.0, "inc": 0.0, "left": 60.0, "oppLeft": 4.0}
    assert "move" in opponent.move(lost, moves, 1500, random.Random(1), clock=scrambling)


def test_draw_respects_ponder_wdl_order_and_min_move():
    too_early = legal_game(2 * (opponent.DRAW_MIN_MOVE - 2))
    assert opponent.draw(FakePonder(wdl=(0.90, 0.05, 0.05)), too_early, 1500) == {"accept": False}

    moves = legal_game(2 * (opponent.DRAW_MIN_MOVE - 1))
    # Player (side to move) has expected score 0.85 -> Ponder has 0.15 -> accept.
    assert opponent.draw(FakePonder(wdl=(0.80, 0.10, 0.10)), moves, 1500) == {"accept": True}
    # Equal position (player 0.50, Ponder 0.50 <= 0.55) -> accept.
    assert opponent.draw(FakePonder(wdl=(0.45, 0.10, 0.45)), moves, 1500) == {"accept": True}
    # Ponder is marginally worse/equal within margin (player 0.46, Ponder 0.54 <= 0.55) -> accept.
    assert opponent.draw(FakePonder(wdl=(0.46, 0.00, 0.54)), moves, 1500) == {"accept": True}
    # Ponder is clearly better (player 0.40, Ponder 0.60 > 0.55) -> decline.
    assert opponent.draw(FakePonder(wdl=(0.30, 0.20, 0.50)), moves, 1500) == {"accept": False}


def test_lifespan_warms_model_and_survives_missing_ponder_or_oserror(monkeypatch):
    import threading

    loaded = threading.Event()
    monkeypatch.setattr(opponent, "model", loaded.set)
    with TestClient(app):
        assert loaded.wait(2)

    for exc in (ImportError("No module named 'ponder'"), OSError("download failed")):
        def fail():
            raise exc

        monkeypatch.setattr(opponent, "model", fail)
        with TestClient(app) as client:
            assert client.get("/health", **KEY).json() == {"ok": True}


@pytest.mark.parametrize("prefix", ["/ponder", "/maia"])
def test_move_and_draw_endpoints_work_on_primary_and_legacy_routes(monkeypatch, prefix):
    moves = legal_game(opponent.RESIGN_MIN_PLY)
    monkeypatch.setattr(opponent, "model", lambda: FakePonder({"a2a3": 1.0}, think_s=2.4))

    assert CLIENT.post(f"{prefix}/move", json={"moves": moves, "level": 1500}).status_code == 401
    out = CLIENT.post(f"{prefix}/move", json={"moves": moves, "level": 2500}, **KEY).json()
    assert out == {"move": "a2a3", "think": 2.4}
    assert CLIENT.post(f"{prefix}/move", json={"moves": ["d2d5"], "level": 1500}, **KEY).status_code == 400
    assert CLIENT.post(f"{prefix}/move", json={"moves": [], "level": 2700}, **KEY).status_code == 400

    resign_moves = legal_game(opponent.RESIGN_MIN_PLY)
    monkeypatch.setattr(opponent, "model", lambda: FakePonder({"a2a3": 1.0}, resign_prob=0.90))
    assert CLIENT.post(f"{prefix}/move", json={"moves": resign_moves, "level": 1500}, **KEY).json() == {"resign": True}

    draw_moves = legal_game(2 * (opponent.DRAW_MIN_MOVE - 1))
    monkeypatch.setattr(opponent, "model", lambda: FakePonder(wdl=(0.50, 0.20, 0.30)))
    assert CLIENT.post(f"{prefix}/draw", json={"moves": draw_moves, "level": 1500}).status_code == 401
    assert CLIENT.post(f"{prefix}/draw", json={"moves": draw_moves, "level": 1500}, **KEY).json() == {"accept": True}
    assert CLIENT.post(f"{prefix}/draw", json={"moves": draw_moves, "level": 2700}, **KEY).status_code == 400
