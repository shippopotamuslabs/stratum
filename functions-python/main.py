"""Python Cloud Functions for Stratum (lift-name embeddings)."""

from __future__ import annotations

import time

from firebase_admin import firestore as admin_firestore, initialize_app
from firebase_functions import https_fn

from guards import (
    EMBEDDING_QUOTA_COLLECTION,
    QUOTA_DOC_ID,
    QuotaExceededError,
    check_and_next_quota,
    is_entitled_from_docs,
    utc_day_key,
    utc_month_key,
    validate_exercise_names,
)

initialize_app()


def _assert_entitled(db, uid: str) -> None:
    override_ref = db.document(f"users/{uid}/entitlement/override")
    play_ref = db.document(f"users/{uid}/entitlement/play")
    override_snap = override_ref.get()
    play_snap = play_ref.get()
    override_doc = override_snap.to_dict() if override_snap.exists else None
    play_doc = play_snap.to_dict() if play_snap.exists else None
    now_ms = int(time.time() * 1000)
    if not is_entitled_from_docs(override_doc, play_doc, now_ms):
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.PERMISSION_DENIED,
            message="Stratum membership required.",
        )


def _consume_embedding_quota(db, uid: str) -> None:
    quota_ref = db.document(f"users/{uid}/{EMBEDDING_QUOTA_COLLECTION}/{QUOTA_DOC_ID}")
    day_key = utc_day_key()
    month_key = utc_month_key()

    @admin_firestore.transactional
    def _update_in_tx(transaction) -> None:
        snap = quota_ref.get(transaction=transaction)
        existing = snap.to_dict() if snap.exists else None
        next_doc = check_and_next_quota(existing, day_key, month_key)
        transaction.set(
            quota_ref,
            {**next_doc, "updatedAt": admin_firestore.SERVER_TIMESTAMP},
            merge=True,
        )

    try:
        _update_in_tx(db.transaction())
    except QuotaExceededError as exc:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.RESOURCE_EXHAUSTED,
            message=str(exc),
        ) from exc


@https_fn.on_call(enforce_app_check=True, timeout_sec=120, memory=1024)
def embed_exercise_names(req: https_fn.CallableRequest) -> dict:
    if req.auth is None:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.UNAUTHENTICATED,
            message="Sign-in required.",
        )
    uid = req.auth.uid
    data = req.data or {}
    try:
        names = validate_exercise_names(data.get("names"))
    except ValueError as exc:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.INVALID_ARGUMENT,
            message=str(exc),
        ) from exc

    db = admin_firestore.client()
    _assert_entitled(db, uid)
    _consume_embedding_quota(db, uid)

    try:
        from embedding.lift_name_embedder import EMBEDDING_DIM, embed_texts
        from embedding.normalize import normalize_for_matching

        normalized = [normalize_for_matching(name) for name in names]
        vectors = embed_texts(normalized)
        embeddings = {
            name: vector
            for name, vector in zip(names, vectors, strict=True)
            if len(vector) == EMBEDDING_DIM
        }
        return {"embeddings": embeddings, "dimensions": EMBEDDING_DIM}
    except Exception as exc:  # noqa: BLE001
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.INTERNAL,
            message=str(exc),
        ) from exc
