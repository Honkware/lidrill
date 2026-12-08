"""Opening policy probabilities match Ponder's move distribution (using Sys1 without Sys2)."""

import os
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

os.environ["DATA_DIR"] = os.path.join(os.path.dirname(__file__), ".test-data")
os.environ["LIDRILL_KEY"] = "test-key"

import chess  # noqa: E402
import openings  # noqa: E402
import opponent  # noqa: E402
from app import app  # noqa: E402

KEY = {"headers": {"x-lidrill-key": "test-key"}}
CLIENT = TestClient(app)


@dataclass
class FakePred:
    move_probs: dict[str, float]


class FakePolicyModel:
    def __init__(self, move_probs):
        self.move_probs = move_probs
        self.used = []
        self.positions = []

    def predict_policy(self, pos: opponent.Position):
        self.used.append(("policy", pos.level, pos.moves))
        self.positions.append(pos)
        probs = self.move_probs(pos) if callable(self.move_probs) else self.move_probs
        return FakePred(probs)

    def predict(self, pos: opponent.Position):
        self.used.append(("full", pos.level, pos.moves))
        self.positions.append(pos)
        probs = self.move_probs(pos) if callable(self.move_probs) else self.move_probs
        return FakePred(probs)


def test_policy_prefers_fast_sys1_method_filters_legal_and_sorts():
    fake = FakePolicyModel({"e2e4": 0.3, "d2d4": 0.6, "g1f3": 0.1, "e2e5": 0.9})
    out = openings.policy(fake, [], 1500)
    assert fake.used[0][0] == "policy"
    assert [m["uci"] for m in out] == ["d2d4", "e2e4", "g1f3"]
    assert sum(m["p"] for m in out) == pytest.approx(1.0, abs=1e-3)


def test_policy_covers_full_range_and_normalizes_castling():
    fake = FakePolicyModel({"g8f6": 0.7, "d7d5": 0.3})
    out = openings.policy(fake, "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1h1".split(), 2600)
    assert fake.used[-1] == ("policy", 2600, ("e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5", "e1g1"))
    assert [m["uci"] for m in out] == ["g8f6", "d7d5"]

    for bad in (590, 2610):
        with pytest.raises(ValueError):
            openings.policy(fake, [], bad)
    with pytest.raises(ValueError):
        openings.policy(fake, ["e2e5"], 1500)


@pytest.mark.parametrize("prefix", ["/ponder", "/maia"])
def test_policy_endpoints_work_on_primary_and_legacy_routes(monkeypatch, prefix):
    monkeypatch.setattr(opponent, "model", lambda: FakePolicyModel({"g8f6": 0.25, "d7d5": 0.5, "e7e6": 0.25}))
    body = {"moves": ["d2d4"], "level": 1500}
    assert CLIENT.post(f"{prefix}/policy", json=body).status_code == 401
    out = CLIENT.post(f"{prefix}/policy", json=body, **KEY).json()
    assert list(out) == ["moves"]
    assert [m["uci"] for m in out["moves"]] == ["d7d5", "e7e6", "g8f6"]
    assert CLIENT.post(f"{prefix}/policy", json={"moves": ["d2d5"], "level": 1500}, **KEY).status_code == 400


def test_priors_fen_only_uses_sys1_and_normalizes_by_level():
    fen = "r2q1rk1/ppp2ppp/2n1bn2/3pp3/4P3/2NP1N2/PPP2PPP/R1BQKB1R w KQ - 2 7"
    fake = FakePolicyModel(
        lambda pos: (
            {"f1e2": 0.5, "e4d5": 0.2, "c1g5": 0.3, "f1b5": 0.9, "a2a3": -0.1}
            if pos.level == 1400
            else {"e4d5": 0.6, "c1e3": 0.3, "f1e2": 0.1, "f1b5": 0.8}
        )
    )
    out = openings.priors(fake, fen, [1400, 2400])
    assert fake.used == [("policy", 1400, ()), ("policy", 2400, ())]
    assert fake.positions[0].fen == chess.Board(fen).fen()
    assert [m["uci"] for m in out["1400"]] == ["f1e2", "c1g5", "e4d5", "a2a3"]
    assert [m["uci"] for m in out["2400"]] == ["e4d5", "c1e3", "f1e2"]
    assert sum(m["p"] for m in out["1400"]) == pytest.approx(1.0, abs=1e-3)
    assert sum(m["p"] for m in out["2400"]) == pytest.approx(1.0, abs=1e-3)


def test_priors_passes_matching_normalized_moves_and_falls_back_on_mismatch():
    moves = "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 e1h1 d7d6".split()
    board, norm = opponent.replay(moves)
    fen = board.fen()

    fake = FakePolicyModel({"c2c3": 0.5, "d2d3": 0.5})
    openings.priors(fake, fen, [1600], moves=moves)
    assert fake.used == [("policy", 1600, norm)]
    assert "e1g1" in norm

    # Double-pawn-push FEN with "-" en passant still matches the replayed moves.
    dp_moves = "e2e4 e7e5 g1f3 b8c6 d2d4".split()
    dp_board, dp_norm = opponent.replay(dp_moves)
    dp_fake = FakePolicyModel({"e5d4": 0.8, "d7d6": 0.2})
    openings.priors(dp_fake, dp_board.fen(), [1500], moves=dp_moves)
    assert dp_fake.used == [("policy", 1500, dp_norm)]

    # Mismatched, partial, illegal, or overlong move lists fall back to () without failing.
    ep_board = chess.Board()
    for u in "e2e4 a7a6 e4e5 d7d5".split():
        ep_board.push_uci(u)
    ep_no_capture_fen = ep_board.fen().replace(" d6 ", " - ")

    for bad_fen, bad_moves in (
        (fen, ["e2e4", "e7e5"]),
        (fen, ["e2e5"]),
        (fen, ["not_uci"]),
        (fen, ["e2e4"] * (opponent.MAX_PLIES + 1)),
        (ep_no_capture_fen, "e2e4 a7a6 e4e5 d7d5".split()),
    ):
        fb = FakePolicyModel({"c2c3": 0.4, "d2d3": 0.6} if bad_fen == fen else {"e5f6": 0.5, "g1f3": 0.5})
        res = openings.priors(fb, bad_fen, [1500], moves=bad_moves)
        assert fb.used == [("policy", 1500, ())]
        assert sum(m["p"] for m in res["1500"]) == pytest.approx(1.0, abs=1e-3)


def test_priors_deduplicates_levels_falls_back_to_predict_and_rejects_empty_mass():
    fake = FakePolicyModel({"e2e4": 0.6, "d2d4": 0.4})
    out = openings.priors(fake, chess.STARTING_FEN, [2400, 2400])
    assert list(out) == ["2400"]
    assert len(fake.used) == 1

    triple = FakePolicyModel({"e2e4": 0.6, "d2d4": 0.4})
    out3 = openings.priors(triple, chess.STARTING_FEN, [600, 2600, 600])
    assert list(out3) == ["600", "2600"]
    assert [call[1] for call in triple.used] == [600, 2600]

    class PredictOnlyModel:
        def __init__(self):
            self.calls = 0

        def predict(self, pos: opponent.Position):
            self.calls += 1
            return FakePred({"e2e4": 0.25, "d2d4": 0.25, "c2c4": 0.0, "e2e5": 0.5})

    only_predict = PredictOnlyModel()
    fallback_out = openings.priors(only_predict, chess.STARTING_FEN, [1200])
    assert only_predict.calls == 1
    assert fallback_out["1200"] == [
        {"uci": "d2d4", "p": 0.5},
        {"uci": "e2e4", "p": 0.5},
        {"uci": "c2c4", "p": 0.0},
    ]

    empty_mass = FakePolicyModel({"e2e5": 0.9, "d2d4": 0.0})
    with pytest.raises(ValueError, match="no probability mass"):
        openings.priors(empty_mass, chess.STARTING_FEN, [1500])


def test_priors_endpoint_auth_roundtrip_and_validation(monkeypatch):
    fen = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3"
    moves = "e2e4 e7e5 g1f3 b8c6".split()
    fake = FakePolicyModel(
        lambda pos: (
            {"f1b5": 0.4, "f1c4": 0.4, "d2d4": 0.2}
            if pos.level == 1400
            else {"f1b5": 0.7, "f1c4": 0.2, "d2d4": 0.1}
        )
    )
    monkeypatch.setattr(opponent, "model", lambda: fake)

    payload = {"fen": fen, "levels": [1400, 2400], "moves": moves}
    assert CLIENT.post("/ponder/priors", json=payload).status_code == 401
    assert CLIENT.post("/ponder/priors", json=payload, headers={"x-lidrill-key": "wrong"}).status_code == 401

    res = CLIENT.post("/ponder/priors", json=payload, **KEY)
    assert res.status_code == 200
    body = res.json()
    assert list(body) == ["policies"]
    assert list(body["policies"]) == ["1400", "2400"]
    assert [m["uci"] for m in body["policies"]["2400"]] == ["f1b5", "f1c4", "d2d4"]
    assert fake.used[-1] == ("policy", 2400, tuple(moves))

    fen_only = CLIENT.post("/ponder/priors", json={"fen": fen, "levels": [600, 1500, 2600]}, **KEY)
    assert fen_only.status_code == 200
    assert list(fen_only.json()["policies"]) == ["600", "1500", "2600"]
    assert fake.used[-1] == ("policy", 2600, ())

    checkmated = "rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3"
    for bad in (
        {"fen": "not-a-fen", "levels": [1400]},
        {"fen": checkmated, "levels": [1400]},
        {"fen": fen, "levels": []},
        {"fen": fen, "levels": [1000, 1200, 1400, 1600]},
        {"fen": fen, "levels": [1400, 1400, 1400, 1400]},
        {"fen": fen, "levels": [590]},
        {"fen": fen, "levels": [2610]},
    ):
        assert CLIENT.post("/ponder/priors", json=bad, **KEY).status_code == 400
