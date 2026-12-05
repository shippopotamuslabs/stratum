"""Google OIDC ID-token verification for the Python solver HTTP service (STR-342)."""

from __future__ import annotations

import os
from typing import Any, Callable

from google.auth.transport import requests as google_requests
from google.oauth2 import id_token

VALID_GOOGLE_ISSUERS = frozenset({"https://accounts.google.com", "accounts.google.com"})
SOLVER_AUTH_AUDIENCE_ENV = "SOLVER_AUTH_AUDIENCE"
SOLVER_ALLOWED_CALLER_EMAILS_ENV = "SOLVER_ALLOWED_CALLER_EMAILS"

_TOKEN_REQUEST: google_requests.Request | None = None


class AuthError(Exception):
    """HTTP-mapped authentication/authorization rejection."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _get_token_request() -> google_requests.Request:
    global _TOKEN_REQUEST
    if _TOKEN_REQUEST is None:
        _TOKEN_REQUEST = google_requests.Request()
    return _TOKEN_REQUEST


def _normalize_audience(value: str) -> str:
    return value.strip().rstrip("/")


def parse_csv_env(
    name: str,
    *,
    strip_trailing_slash: bool = False,
    lowercase: bool = False,
    env: dict[str, str] | os._Environ[str] = os.environ,
) -> frozenset[str]:
    raw = env.get(name, "")
    items: list[str] = []
    for part in raw.split(","):
        cleaned = part.strip()
        if strip_trailing_slash:
            cleaned = cleaned.rstrip("/")
        if lowercase:
            cleaned = cleaned.lower()
        if cleaned:
            items.append(cleaned)
    return frozenset(items)


def _extract_bearer_token(auth_header: str | None) -> str:
    if not isinstance(auth_header, str):
        raise AuthError(401, "Unauthorized")
    parts = auth_header.strip().split()
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1]:
        raise AuthError(401, "Unauthorized")
    return parts[1]


def _default_verify_token(token: str) -> dict[str, Any]:
    # Verify Google signature + expiry first, then validate audience against the
    # configured expected_audiences set (supports trailing-slash normalization).
    return id_token.verify_oauth2_token(token, _get_token_request(), audience=None)


def _extract_audiences(aud_claim: Any) -> set[str]:
    if isinstance(aud_claim, str):
        norm = _normalize_audience(aud_claim)
        return {norm} if norm else set()
    if isinstance(aud_claim, list):
        out: set[str] = set()
        for item in aud_claim:
            if isinstance(item, str):
                norm = _normalize_audience(item)
                if norm:
                    out.add(norm)
        return out
    return set()


def verify_google_oidc_header(
    auth_header: str | None,
    *,
    expected_audiences: frozenset[str],
    allowed_emails: frozenset[str] = frozenset(),
    verify_token_fn: Callable[[str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate `Authorization: Bearer <oidc-id-token>` and enforce audience + optional caller allowlist."""
    if not expected_audiences:
        raise AuthError(401, "Unauthorized")

    token = _extract_bearer_token(auth_header)
    verifier = verify_token_fn or _default_verify_token
    try:
        claims = verifier(token)
    except AuthError:
        raise
    except Exception as exc:
        raise AuthError(401, "Unauthorized") from exc

    if not isinstance(claims, dict):
        raise AuthError(401, "Unauthorized")

    issuer = claims.get("iss")
    if issuer not in VALID_GOOGLE_ISSUERS:
        raise AuthError(401, "Unauthorized")

    token_audiences = _extract_audiences(claims.get("aud"))
    if not (token_audiences & expected_audiences):
        raise AuthError(401, "Unauthorized")

    if allowed_emails:
        email = claims.get("email")
        email_verified = claims.get("email_verified")
        if (
            email_verified is not True
            or not isinstance(email, str)
            or email.strip().lower() not in allowed_emails
        ):
            raise AuthError(403, "Forbidden")

    return claims


def default_authenticator(auth_header: str | None) -> dict[str, Any]:
    """Authenticate using SOLVER_AUTH_AUDIENCE and SOLVER_ALLOWED_CALLER_EMAILS."""
    expected_audiences = parse_csv_env(SOLVER_AUTH_AUDIENCE_ENV, strip_trailing_slash=True)
    allowed_emails = parse_csv_env(SOLVER_ALLOWED_CALLER_EMAILS_ENV, lowercase=True)
    return verify_google_oidc_header(
        auth_header,
        expected_audiences=expected_audiences,
        allowed_emails=allowed_emails,
    )
