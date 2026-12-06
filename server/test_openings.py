"""Opening policy probabilities match Ponder's move distribution (using Sys1 without Sys2)."""

import os
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

os.environ["DATA_DIR"] = os.path.join(os.path.dirname(__file__), ".test-data")
os.environ["LIDRILL_KEY"] = "test-key"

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

    def predict_policy(self, pos: opponent.Position):
        self.used.append(("policy", pos.level, pos.moves))
        return FakePred(self.move_probs)

    def predict(self, pos: opponent.Position):
        self.used.append(("full", pos.level, pos.moves))
        return FakePred(self.move_probs)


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
