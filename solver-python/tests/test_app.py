"""HTTP service tests: version dispatch, JSON errors, health, live round-trip."""

import json
import threading
import urllib.request

import pytest

from solver.app import _Handler, handle_solve, make_handler
from solver.auth import AuthError, verify_google_oidc_header
from solver.model import solve_payload

from .support import tiny_request


def test_body_major_must_match_url():
    payload = tiny_request()
    payload["modelVersion"] = "v1"
    # Unknown URL major -> rejected before any solve.
    status, body = handle_solve(2, payload)
    assert status == 400
    assert "error" in body


def test_unknown_body_major_rejected_as_json_error():
    payload = tiny_request()
    payload["modelVersion"] = "v2"
    status, body = handle_solve(1, payload)
    assert status == 400
    assert "error" in body


def test_missing_body_version_matches_solve_v1(monkeypatch):
    monkeypatch.setenv("SOLVER_MAX_TIME_SECONDS", "15")
    payload = tiny_request()
    del payload["modelVersion"]
    status, body = handle_solve(1, payload)
    assert status == 200
    assert body["modelVersion"] == "v1"
    assert len(body["sessions"]) == 1


def test_malformed_payload_is_400():
    status, body = handle_solve(1, {"modelVersion": "v1"})
    assert status == 400
    assert "error" in body


def test_unbounded_dimensions_and_targets_rejected_400():
    bad_days = tiny_request()
    bad_days["context"]["trainingDaysPerWeek"] = 100000
    status, body = handle_solve(1, bad_days)
    assert status == 400
    assert "trainingDaysPerWeek" in body["error"]

    bad_cycle = tiny_request()
    bad_cycle["context"]["cycleLength"] = 10000
    status, body = handle_solve(1, bad_cycle)
    assert status == 400
    assert "cycleLength" in body["error"]

    bad_session = tiny_request()
    bad_session["context"]["sessionLengthMinutes"] = 500
    status, body = handle_solve(1, bad_session)
    assert status == 400
    assert "sessionLengthMinutes" in body["error"]

    bad_target = tiny_request()
    first_muscle = next(iter(bad_target["weeklyTargets"]))
    bad_target["weeklyTargets"][first_muscle]["max"] = 500.0
    status, body = handle_solve(1, bad_target)
    assert status == 400
    assert "weeklyTargets" in body["error"]

    oversized_lifts = tiny_request()
    sample_lift = next(iter(oversized_lifts["context"]["liftsById"].values()))
    oversized_lifts["context"]["liftsById"] = {
        f"lift-{i}": dict(sample_lift, id=f"lift-{i}") for i in range(501)
    }
    status, body = handle_solve(1, oversized_lifts)
    assert status == 400
    assert "liftsById" in body["error"]


def test_tiny_request_solves_with_low_tier_property():
    from .support import assert_no_back_to_back_low_tier_small_isolation

    payload = tiny_request()
    response = solve_payload(payload, max_time_seconds=15.0)
    assert len(response["sessions"]) == 1
    assert_no_back_to_back_low_tier_small_isolation(payload, response)


class TestLiveServer:
    @pytest.fixture
    def server(self, monkeypatch):
        from http.server import ThreadingHTTPServer

        monkeypatch.setenv("SOLVER_MAX_TIME_SECONDS", "15")

        def test_auth(auth_header):
            if auth_header != "Bearer test-oidc-token":
                raise AuthError(401, "Unauthorized")
            return {"sub": "test"}

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(test_auth))
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        yield port
        httpd.shutdown()

    @pytest.fixture
    def unconfigured_server(self, monkeypatch):
        from http.server import ThreadingHTTPServer

        monkeypatch.setenv("SOLVER_MAX_TIME_SECONDS", "15")
        monkeypatch.delenv("SOLVER_AUTH_AUDIENCE", raising=False)
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        yield port
        httpd.shutdown()

    def _post(self, port, path, body, auth_header="Bearer test-oidc-token"):
        headers = {"Content-Type": "application/json"}
        if auth_header is not None:
            headers["Authorization"] = auth_header
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=json.dumps(body).encode(),
            headers=headers,
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_health(self, server):
        with urllib.request.urlopen(
            f"http://127.0.0.1:{server}/health", timeout=10
        ) as resp:
            assert resp.status == 200
            body = json.loads(resp.read().decode())
            assert body["status"] == "ok"

    def test_unauthenticated_post_rejected_401(self, server):
        status, body = self._post(server, "/solve/v1", tiny_request(), auth_header=None)
        assert status == 401
        assert body["error"] == "Unauthorized"

    def test_default_handler_fails_closed_without_audience_config(self, unconfigured_server):
        status, body = self._post(
            unconfigured_server, "/solve/v1", tiny_request(), auth_header="Bearer any"
        )
        assert status == 401
        assert body["error"] == "Unauthorized"

    def test_solve_v1_round_trip(self, server):
        status, body = self._post(server, "/solve/v1", tiny_request())
        assert status == 200
        assert body["modelVersion"] == "v1"
        assert len(body["sessions"]) == 1

    def test_solve_v2_rejected(self, server):
        payload = tiny_request()
        payload["modelVersion"] = "v2"
        status, body = self._post(server, "/solve/v1", payload)
        assert status == 400
        assert "error" in body


class TestOidcAuth:
    AUDIENCES = frozenset({"https://stratum-solver-py.run.app"})
    CALLERS = frozenset({"worker@stratum-a1a5b.iam.gserviceaccount.com"})

    def test_rejects_empty_audiences_fail_closed(self):
        with pytest.raises(AuthError) as exc:
            verify_google_oidc_header(
                "Bearer tok",
                expected_audiences=frozenset(),
                verify_token_fn=lambda _: {
                    "iss": "https://accounts.google.com",
                    "aud": "https://stratum-solver-py.run.app",
                },
            )
        assert exc.value.status == 401

    def test_rejects_missing_or_malformed_header(self):
        for header in (None, "", "Basic abc", "Bearer", "Bearer a b"):
            with pytest.raises(AuthError) as exc:
                verify_google_oidc_header(
                    header,
                    expected_audiences=self.AUDIENCES,
                    verify_token_fn=lambda _: {},
                )
            assert exc.value.status == 401

    def test_rejects_wrong_audience_and_wrong_issuer(self):
        with pytest.raises(AuthError) as exc:
            verify_google_oidc_header(
                "Bearer tok",
                expected_audiences=self.AUDIENCES,
                verify_token_fn=lambda _: {
                    "iss": "https://accounts.google.com",
                    "aud": "https://other.run.app",
                },
            )
        assert exc.value.status == 401

        with pytest.raises(AuthError) as exc2:
            verify_google_oidc_header(
                "Bearer tok",
                expected_audiences=self.AUDIENCES,
                verify_token_fn=lambda _: {
                    "iss": "https://evil.example.com",
                    "aud": "https://stratum-solver-py.run.app",
                },
            )
        assert exc2.value.status == 401

    def test_enforces_email_allowlist_and_verified_flag(self):
        with pytest.raises(AuthError) as exc_unverified:
            verify_google_oidc_header(
                "Bearer tok",
                expected_audiences=self.AUDIENCES,
                allowed_emails=self.CALLERS,
                verify_token_fn=lambda _: {
                    "iss": "https://accounts.google.com",
                    "aud": "https://stratum-solver-py.run.app",
                    "email": "worker@stratum-a1a5b.iam.gserviceaccount.com",
                    "email_verified": False,
                },
            )
        assert exc_unverified.value.status == 403

        with pytest.raises(AuthError) as exc_wrong_email:
            verify_google_oidc_header(
                "Bearer tok",
                expected_audiences=self.AUDIENCES,
                allowed_emails=self.CALLERS,
                verify_token_fn=lambda _: {
                    "iss": "https://accounts.google.com",
                    "aud": "https://stratum-solver-py.run.app",
                    "email": "stranger@example.com",
                    "email_verified": True,
                },
            )
        assert exc_wrong_email.value.status == 403

        claims = verify_google_oidc_header(
            "Bearer tok",
            expected_audiences=self.AUDIENCES,
            allowed_emails=self.CALLERS,
            verify_token_fn=lambda _: {
                "iss": "https://accounts.google.com",
                "aud": "https://stratum-solver-py.run.app/",
                "email": "Worker@stratum-a1a5b.iam.gserviceaccount.com",
                "email_verified": True,
            },
        )
        assert claims["email_verified"] is True
