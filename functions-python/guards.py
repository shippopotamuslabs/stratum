"""Pure guard helpers for Python Cloud Functions (validation, entitlement, quota)."""

from __future__ import annotations

from datetime import datetime, timezone
import math

MAX_BATCH_SIZE = 200
MAX_EXERCISE_NAME_LENGTH = 200

EMBED_DAILY_CAP = 20
EMBED_MONTHLY_CAP = 60
EMBEDDING_QUOTA_COLLECTION = "embeddingQuota"
QUOTA_DOC_ID = "current"


class QuotaExceededError(Exception):
    """Raised when a user's daily or monthly embedding quota is exhausted."""


def utc_month_key(now: datetime | None = None) -> str:
    dt = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return f"{dt.year:04d}-{dt.month:02d}"


def utc_day_key(now: datetime | None = None) -> str:
    dt = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return f"{dt.year:04d}-{dt.month:02d}-{dt.day:02d}"


def validate_exercise_names(raw_names: object) -> list[str]:
    """Validate and return exercise name strings for embedding inference."""
    if not isinstance(raw_names, list) or not raw_names:
        raise ValueError("names must be a non-empty list of strings.")
    if len(raw_names) > MAX_BATCH_SIZE:
        raise ValueError(f"names exceeds maximum batch size of {MAX_BATCH_SIZE}.")
    validated: list[str] = []
    for entry in raw_names:
        if not isinstance(entry, str):
            raise ValueError("Each exercise name must be a string.")
        if not entry.strip():
            raise ValueError("Exercise names must not be blank.")
        if len(entry) > MAX_EXERCISE_NAME_LENGTH:
            raise ValueError(
                f"Exercise name exceeds maximum length of {MAX_EXERCISE_NAME_LENGTH} characters."
            )
        validated.append(entry)
    return validated


def _is_finite_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def is_entitled_from_docs(
    override_doc: dict | None,
    play_doc: dict | None,
    now_ms: int,
) -> bool:
    """Mirror `functions/src/entitlement/assertEntitled.ts` pure entitlement decision."""
    if isinstance(override_doc, dict) and override_doc.get("freeAccess") is True:
        return True
    if not isinstance(play_doc, dict) or play_doc.get("active") is not True:
        return False
    expiry = play_doc.get("expiryTimeMillis")
    return _is_finite_number(expiry) and expiry > now_ms


def _non_neg_int(value: object) -> int:
    if not _is_finite_number(value) or float(value) < 0:
        return 0
    return int(math.floor(float(value)))


def check_and_next_quota(
    doc: dict | None,
    day_key: str,
    month_key: str,
    daily_cap: int = EMBED_DAILY_CAP,
    monthly_cap: int = EMBED_MONTHLY_CAP,
) -> dict:
    """Assert quota is available for `day_key`/`month_key` and return next counter doc."""
    current_month = (
        _non_neg_int(doc.get("monthCount"))
        if isinstance(doc, dict) and doc.get("monthKey") == month_key
        else 0
    )
    current_day = (
        _non_neg_int(doc.get("dayCount"))
        if isinstance(doc, dict) and doc.get("dayKey") == day_key
        else 0
    )
    if current_month >= monthly_cap:
        raise QuotaExceededError(
            f"Monthly embedding limit reached ({monthly_cap} per month). Try again next month."
        )
    if current_day >= daily_cap:
        raise QuotaExceededError(
            f"Daily embedding limit reached ({daily_cap} per day). Try again tomorrow."
        )
    return {
        "monthKey": month_key,
        "dayKey": day_key,
        "monthCount": current_month + 1,
        "dayCount": current_day + 1,
    }
