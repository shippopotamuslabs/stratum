"""Unit tests for Python callable validation, entitlement, and quota guards."""

from __future__ import annotations

from datetime import datetime, timezone
import math

import pytest

from guards import (
    EMBED_DAILY_CAP,
    EMBED_MONTHLY_CAP,
    MAX_BATCH_SIZE,
    MAX_EXERCISE_NAME_LENGTH,
    QuotaExceededError,
    check_and_next_quota,
    is_entitled_from_docs,
    utc_day_key,
    utc_month_key,
    validate_exercise_names,
)


def test_validate_exercise_names_accepts_valid_batch():
    names = ["Bench Press", "Back Squat"]
    assert validate_exercise_names(names) == names


def test_validate_exercise_names_rejects_empty_non_list_and_over_batch():
    for bad in (None, "bench", [], {}):
        with pytest.raises(ValueError, match="non-empty list"):
            validate_exercise_names(bad)

    too_many = [f"Lift {i}" for i in range(MAX_BATCH_SIZE + 1)]
    with pytest.raises(ValueError, match="maximum batch size"):
        validate_exercise_names(too_many)


def test_validate_exercise_names_rejects_non_string_blank_and_over_length():
    with pytest.raises(ValueError, match="string"):
        validate_exercise_names([123])  # type: ignore[list-item]

    with pytest.raises(ValueError, match="blank"):
        validate_exercise_names(["   "])

    assert validate_exercise_names(["x" * MAX_EXERCISE_NAME_LENGTH]) == [
        "x" * MAX_EXERCISE_NAME_LENGTH
    ]
    with pytest.raises(ValueError, match="maximum length"):
        validate_exercise_names(["x" * (MAX_EXERCISE_NAME_LENGTH + 1)])


def test_is_entitled_from_docs_matches_override_and_future_play_rules():
    now_ms = 1_700_000_000_000
    assert is_entitled_from_docs({"freeAccess": True}, None, now_ms) is True
    assert is_entitled_from_docs(
        None, {"active": True, "expiryTimeMillis": now_ms + 60_000}, now_ms
    ) is True

    # Deny free users, missing/expired/infinite play entitlements, and wrong types
    assert is_entitled_from_docs(None, None, now_ms) is False
    assert is_entitled_from_docs({"freeAccess": False}, {"active": False}, now_ms) is False
    assert is_entitled_from_docs(None, {"active": True}, now_ms) is False
    assert is_entitled_from_docs(
        None, {"active": True, "expiryTimeMillis": now_ms}, now_ms
    ) is False
    assert is_entitled_from_docs(
        None, {"active": True, "expiryTimeMillis": math.inf}, now_ms
    ) is False
    assert is_entitled_from_docs(
        None, {"active": True, "expiryTimeMillis": True}, now_ms
    ) is False


def test_check_and_next_quota_tracks_daily_monthly_and_rollovers():
    now = datetime(2026, 8, 14, 20, 0, tzinfo=timezone.utc)
    day_key = utc_day_key(now)
    month_key = utc_month_key(now)
    assert day_key == "2026-08-14"
    assert month_key == "2026-08"

    doc = None
    for idx in range(EMBED_DAILY_CAP):
        doc = check_and_next_quota(doc, day_key, month_key)
        assert doc["dayCount"] == idx + 1
        assert doc["monthCount"] == idx + 1

    with pytest.raises(QuotaExceededError, match="Daily embedding limit"):
        check_and_next_quota(doc, day_key, month_key)

    # Next day resets dayCount while keeping monthCount
    next_day = check_and_next_quota(doc, "2026-08-15", month_key)
    assert next_day["dayCount"] == 1
    assert next_day["monthCount"] == EMBED_DAILY_CAP + 1

    # Monthly cap blocks even on a fresh day
    with pytest.raises(QuotaExceededError, match="Monthly embedding limit"):
        check_and_next_quota(
            {"monthKey": month_key, "dayKey": "2026-08-15", "monthCount": EMBED_MONTHLY_CAP, "dayCount": 0},
            "2026-08-16",
            month_key,
        )
