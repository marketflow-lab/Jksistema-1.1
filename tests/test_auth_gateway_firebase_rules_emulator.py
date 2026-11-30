"""Real Firestore Rules tests; run with a local Firestore emulator only.

FIRESTORE_EMULATOR_HOST=127.0.0.1:8787 python -m pytest ... -q
The suite uses a demo project and synthetic identities, never production data.
"""
import base64
import json
import os
import time
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path

import pytest
import requests

from cloud.auth_gateway.app.firebase_sessions import build_grant, resource_hash
from cloud.auth_gateway.app.policy import machine_hash

HOST = os.getenv("FIRESTORE_EMULATOR_HOST", "")
PROJECT = "demo-jk-firebase-scoped"
pytestmark = pytest.mark.skipif(not HOST, reason="Local Firestore emulator required")


def value(raw):
    if raw is None:
        return {"nullValue": None}
    if isinstance(raw, bool):
        return {"booleanValue": raw}
    if isinstance(raw, int):
        return {"integerValue": str(raw)}
    if isinstance(raw, datetime):
        return {"timestampValue": raw.isoformat()}
    if isinstance(raw, str):
        return {"stringValue": raw}
    if isinstance(raw, list):
        return {"arrayValue": {"values": [value(item) for item in raw]}}
    return {"mapValue": {"fields": {key: value(item) for key, item in raw.items()}}}


def token(grant_id, grant, **overrides):
    now = int(time.time())
    claims = {"iss": f"https://securetoken.google.com/{PROJECT}", "aud": PROJECT,
              "sub": grant["uid"], "user_id": grant["uid"], "iat": now, "exp": now + 3600,
              "auth_time": now, "firebase": {"sign_in_provider": "custom", "identities": {}},
              "jk_firebase_v": 1, "jk_firebase_grant": grant_id, "jk_username": grant["username"],
              "jk_client_id": grant["client_id"], "jk_machine_hash": machine_hash(grant["machine_id"])}
    claims.update(overrides)
    encode = lambda item: base64.urlsafe_b64encode(json.dumps(item).encode()).decode().rstrip("=")
    return encode({"alg": "none", "typ": "JWT"}) + "." + encode(claims) + "."


@pytest.fixture
def api():
    assert HOST.startswith(("127.0.0.1:", "localhost:")), "Tests must stay on loopback"
    root = f"http://{HOST}"
    base = f"{root}/v1/projects/{PROJECT}/databases/(default)/documents"
    rules = Path(__file__).resolve().parents[1].joinpath("firestore.rules").read_text(encoding="utf-8")
    result = requests.put(f"{root}/emulator/v1/projects/{PROJECT}:securityRules",
                          json={"rules": {"files": [{"name": "firestore.rules", "content": rules}]}}, timeout=30)
    assert result.ok, result.text
    result = requests.delete(f"{root}/emulator/v1/projects/{PROJECT}/databases/(default)/documents", timeout=30)
    assert result.ok, result.text

    def call(method, path, data=None, auth="owner"):
        body = {"fields": {key: value(item) for key, item in data.items()}} if data is not None else None
        return requests.request(method, f"{base}/{path}", json=body,
                                headers={"Authorization": f"Bearer {auth}"}, timeout=20)

    user = {"username": "ana", "client_id": "empresa-a", "active": True,
            "permissions": {"cadastro": True, "integracao": True}, "machine_ids": ["pc:a", "pc:b"],
            "password_hash": "secret-hash", "max_machines": 2}
    grant = build_grant(user, "ana", "pc:a", "jk_sistema_usuarios")
    grant_id = "a" * 64
    assert call("PATCH", "jk_sistema_usuarios/ana", user).ok
    assert call("PATCH", f"jk_sistema_firebase_grants/{grant_id}", grant).ok
    return call, user, grant, grant_id, token(grant_id, grant), base


def test_own_grant_only_and_no_administrative_data(api):
    call, user, grant, grant_id, auth, base = api
    assert call("GET", f"jk_sistema_firebase_grants/{grant_id}", auth=auth).ok
    for path in ("jk_sistema_usuarios/ana", "users_index/empresa-a", "jk_central_v1_oauth/secret",
                 "jk_sistema_firebase_grants/" + "b" * 64):
        assert call("GET", path, auth=auth).status_code == 403
    assert call("PATCH", f"jk_sistema_firebase_grants/{grant_id}", {**grant, "permissions": {"full": True}}, auth=auth).status_code == 403
    assert call("GET", f"jk_sistema_firebase_grants/{grant_id}", auth=token(grant_id, grant, sub="attacker")).status_code == 403
    assert call("GET", f"jk_sistema_firebase_grants/{grant_id}", auth=token(grant_id, grant, jk_machine_hash="other")).status_code == 403


def _query_links(base, auth, **fields):
    query = {"from": [{"collectionId": "jk_sistema_shared_sync_user_links"}]}
    filters = [
        {"fieldFilter": {"field": {"fieldPath": key}, "op": "EQUAL", "value": value(val)}}
        for key, val in fields.items()
    ]
    if len(filters) == 1:
        query["where"] = filters[0]
    elif filters:
        query["where"] = {"compositeFilter": {"op": "AND", "filters": filters}}
    return requests.post(base + ":runQuery", json={"structuredQuery": query},
                         headers={"Authorization": f"Bearer {auth}"}, timeout=20)


def test_link_reads_require_the_same_username_and_client_in_either_direction(api, monkeypatch):
    import logging

    from google.api_core.exceptions import Forbidden
    from google.cloud.firestore_v1.services.firestore.transports.rest import FirestoreRestTransport
    from google.oauth2.credentials import Credentials

    from backend.services import firebase_user_session, shared_sync_user_identity as identity

    call, _, _, _, auth, base = api
    path = "jk_sistema_shared_sync_user_links/"
    source = {"source_username": "ana", "source_client_id": "empresa-a",
              "target_username": "bia", "target_client_id": "empresa-b"}
    target = {"source_username": "bia", "source_client_id": "empresa-b",
              "target_username": "ana", "target_client_id": "empresa-a"}
    records = {
        # Legacy links do not need a schema number or bundle metadata to be visible.
        "sent": source,
        "received": {**target, "schema": 2, "active": True},
        "source-other-client": {**source, "source_client_id": "empresa-b", "target_client_id": "empresa-a"},
        "target-other-client": {**target, "target_client_id": "empresa-b", "source_client_id": "empresa-a"},
        "other-user": {**source, "source_username": "carla"},
        "incomplete-target": {"source_username": "bia", "source_client_id": "empresa-a", "target_username": "ana"},
    }
    for name, fields in records.items():
        assert call("PATCH", path + name, fields).ok

    for role, expected in [("source", "sent"), ("target", "received")]:
        response = _query_links(base, auth, **{f"{role}_username": "ana", f"{role}_client_id": "empresa-a"})
        assert response.ok, response.text
        assert [row["document"]["name"].rsplit("/", 1)[-1] for row in response.json()
                if "document" in row] == [expected]
        assert call("GET", path + expected, auth=auth).ok

    assert _query_links(base, auth).status_code == 403
    assert _query_links(base, auth, source_username="ana").status_code == 403
    assert _query_links(base, auth, target_client_id="empresa-a").status_code == 403
    assert _query_links(base, auth, target_username="ana", target_client_id="empresa-b").status_code == 403
    for foreign in ("source-other-client", "target-other-client", "other-user", "incomplete-target"):
        assert call("GET", path + foreign, auth=auth).status_code == 403

    # Preserve user authentication when redirecting the REST transport to the emulator.
    monkeypatch.delenv("FIRESTORE_EMULATOR_HOST")
    monkeypatch.setattr(firebase_user_session, "FirestoreRestTransport",
        lambda **kwargs: FirestoreRestTransport(host=f"http://{HOST}", **kwargs))
    db = firebase_user_session.UserFirestoreClient(project=PROJECT, credentials=Credentials(token=auth))
    with pytest.raises(Forbidden):
        list(db.collection(path.rstrip("/")).stream(retry=None, timeout=10))

    session = {"username": "ana", "client_id": "empresa-a"}
    monkeypatch.setattr(identity, "_firebase_db", lambda: db, raising=False)
    monkeypatch.setattr(identity, "_firebase_call_timeout_seconds", lambda: 5, raising=False)
    monkeypatch.setattr(identity, "_firebase_shared_sync_user_links_collection_name",
                        lambda: path.rstrip("/"), raising=False)
    monkeypatch.setattr(identity, "logger", logging.getLogger(__name__), raising=False)
    assert {link["id"] for link in identity._shared_sync_restricted_links(session)} == {"sent", "received"}


def test_link_writes_and_reads_with_an_expired_grant_are_denied(api):
    call, _, grant, grant_id, auth, base = api
    path = "jk_sistema_shared_sync_user_links/"
    incoming = {"source_username": "bia", "source_client_id": "empresa-b",
                "target_username": "ana", "target_client_id": "empresa-a"}
    assert call("PATCH", path + "received", incoming).ok

    assert call("PATCH", path + "new", incoming, auth).status_code == 403
    assert call("PATCH", path + "received", {**incoming, "active": False}, auth).status_code == 403
    assert call("DELETE", path + "received", auth=auth).status_code == 403
    assert requests.get(base + "/" + path + "received", timeout=20).status_code == 403

    expired = {**grant, "expires_at": datetime.fromtimestamp(1, timezone.utc)}
    assert call("PATCH", f"jk_sistema_firebase_grants/{grant_id}", expired).ok
    assert call("GET", path + "received", auth=auth).status_code == 403
    assert _query_links(base, auth, target_username="ana", target_client_id="empresa-a").status_code == 403


@pytest.fixture
def received_delivery(api):
    call, _, grant, _, auth, _ = api
    pair = {"source_username": "bia", "source_client_id": "empresa-b",
            "target_username": "ana", "target_client_id": "empresa-a"}
    scope = "cadastro"
    pointer = resource_hash("shared-sync-user-pair", "empresa-b", "bia", "empresa-a", "ana", scope)
    snap = pointer + "__" + "8" * 32
    link = {"active": True, "scopes": [scope], **pair}
    link_id = resource_hash("shared-sync-link", "empresa-a", "ana", "empresa-b", "bia")
    receiver = {**pair, "link_id": link_id, "scope": scope, "pointer_id": pointer,
                "fernet_key": "synthetic-emulator-only"}
    meta = {**pair, "link_id": receiver["link_id"], "scope": scope, "pointer_id": pointer,
            "client_id": "empresa-b", "schema": 2, "encrypted": True, "visibility": "user-share",
            "id": pointer, "snapshot_id": snap, "chunk_count": 1, "sync_direction": "source_to_target"}
    complete = {**meta, "id": snap, "status": "complete"}
    chunk = {"scope": scope, "pointer_id": pointer, "client_id": "empresa-b",
             "bundle_id": snap, "index": 0, "data": "synthetic"}
    source = {"cliente": "empresa-b", "ativo": True, "permissoes": {"cadastro": True}}
    docs = {
        "user": ("jk_sistema_usuarios/bia", source),
        "link": ("jk_sistema_shared_sync_user_links/" + link_id, link),
        "receiver": ("jk_sistema_shared_sync_user_receivers/" + pointer, receiver),
        "pointer": ("jk_sistema_shared_sync/" + pointer, meta),
        "snapshot": ("jk_sistema_shared_sync/" + snap, complete),
        "chunk": ("jk_sistema_shared_sync_chunks/" + snap + "_00000", chunk),
    }
    for path, doc in docs.values():
        assert call("PATCH", path, doc).ok
    return call, grant, auth, docs


def test_only_nominal_recipient_gets_key_and_complete_published_bundle(received_delivery):
    call, grant, auth, docs = received_delivery
    for name in ("receiver", "pointer", "snapshot", "chunk"):
        path, data = docs[name]
        result = call("GET", path, auth=auth)
        assert result.ok, (name, result.text)
        assert call("PATCH", path, data, auth).status_code == 403
        assert call("DELETE", path, auth=auth).status_code == 403
        assert call("GET", path.rsplit("/", 1)[0], auth=auth).status_code == 403

    pointer_path, meta = docs["pointer"]
    authority = pointer_path + "__v2_authority"
    assert call("GET", authority, auth=auth).status_code == 404
    assert call("PATCH", authority, meta).ok
    assert call("GET", authority, auth=auth).ok
    assert call("DELETE", pointer_path).ok
    assert call("GET", pointer_path, auth=auth).status_code == 404
    assert call("GET", pointer_path + "__" + "9" * 32, auth=auth).status_code == 403
    assert call("GET", "jk_sistema_shared_sync/" + "f" * 64 + "__v2_authority", auth=auth).status_code == 403

    receiver_path, receiver = docs["receiver"]
    own = grant["scope_pointers"]["cadastro"]
    wrong = receiver_path.rsplit("/", 1)[0] + "/" + own
    assert call("PATCH", wrong, {**receiver, "pointer_id": own}).ok
    assert call("GET", wrong, auth=auth).status_code == 403


def test_restricted_client_downloads_and_decrypts_received_zip_through_rules(received_delivery, monkeypatch):
    import hashlib
    import io
    import logging
    import zipfile
    from types import SimpleNamespace
    from google.api_core.exceptions import Forbidden
    from google.cloud.firestore_v1.services.firestore.transports.rest import FirestoreRestTransport
    from google.oauth2.credentials import Credentials
    from backend.services import firebase_user_session, shared_sync, shared_sync_config, shared_sync_remote as remote

    call, _, auth, docs = received_delivery
    path, meta = docs["pointer"]
    pointer = meta["pointer_id"]
    with io.BytesIO() as buffer:
        with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("files/cadastro_produtos.csv", b"sku-demo,1\n" * 50_000)
        bundle = buffer.getvalue()
    secret = b"synthetic sender secret"
    encrypted = remote._shared_sync_encrypt_bundle(pointer, bundle, secret)
    receiver = remote._shared_sync_user_receiver_document(pointer, meta, meta["scope"])
    assert receiver
    receiver["fernet_key"] = remote._shared_sync_fernet_key(pointer, secret).decode("ascii")
    assert call("PATCH", docs["receiver"][0], receiver).ok

    chunk_bytes = remote.SHARED_SYNC_CHUNK_CHARS // 4 * 3
    chunks = [encrypted[start:start + chunk_bytes] for start in range(0, len(encrypted), chunk_bytes)]
    assert len(chunks) > 1
    meta = {**meta, "bundle_sha256": hashlib.sha256(encrypted).hexdigest(),
            "bundle_bytes": len(encrypted), "chunk_count": len(chunks)}
    assert call("PATCH", path, meta).ok
    assert call("PATCH", docs["snapshot"][0], {**meta, "status": "complete", "id": meta["snapshot_id"]}).ok
    for index, part in enumerate(chunks):
        data = {**docs["chunk"][1], "index": index, "data": base64.b64encode(part).decode("ascii")}
        assert call("PATCH", f"jk_sistema_shared_sync_chunks/{meta['snapshot_id']}_{index:05d}", data).ok

    monkeypatch.delenv("FIRESTORE_EMULATOR_HOST")
    monkeypatch.setattr(firebase_user_session, "FirestoreRestTransport",
        lambda **kwargs: FirestoreRestTransport(host=f"http://{HOST}", **kwargs))
    db = firebase_user_session.UserFirestoreClient(project=PROJECT, credentials=Credentials(token=auth))
    with pytest.raises(Forbidden):
        db.collection("jk_sistema_usuarios").document("ana").get(retry=None, timeout=10)
    identity = SimpleNamespace(identity={"username": "ana", "client_id": "empresa-a", "machine_id": "pc:a"})
    monkeypatch.setattr(firebase_user_session, "current", lambda *args, **kwargs: identity)
    monkeypatch.setattr(remote, "_firebase_db", lambda: db, raising=False)
    monkeypatch.setattr(remote, "_firebase_deve_usar", lambda: True, raising=False)
    monkeypatch.setattr(shared_sync_config, "_env_texto", lambda *args: "", raising=False)
    monkeypatch.setattr(remote, "_firebase_call_timeout_seconds", lambda: 10, raising=False)
    monkeypatch.setattr(remote, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(remote, "_shared_sync_encryption_secret", lambda: pytest.fail("Recipient used sender secret"))

    restored, public_meta = remote._shared_sync_obter_bundle_por_id(pointer)
    assert restored == bundle
    assert "fernet_key" not in public_meta
    previous = remote._shared_sync_remote_meta_by_id(meta["snapshot_id"], strict=True)
    assert previous["status"] == "complete" and previous["id"] == meta["snapshot_id"]


def test_receiver_proof_revocation_applies_to_key_metadata_and_chunks(received_delivery):
    call, _, auth, docs = received_delivery
    for entity, changed in (
        ("link", {"active": False}), ("link", {"target_client_id": "empresa-c"}),
        ("link", {"source_client_id": "empresa-c"}), ("link", {"scopes": []}),
        ("receiver", {"target_username": "carla"}), ("receiver", {"target_client_id": "empresa-c"}),
        ("receiver", {"scope": "vendas"}), ("user", {"ativo": False}),
        ("user", {"cliente": "empresa-c"}), ("user", {"permissoes": {"favoritos": True}}),
    ):
        path, original = docs[entity]
        assert call("PATCH", path, {**original, **changed}).ok
        for name in ("receiver", "pointer", "chunk"):
            assert call("GET", docs[name][0], auth=auth).status_code == 403, (entity, changed, name)
        assert call("PATCH", path, original).ok


def test_delivery_metadata_and_chunks_must_match_the_same_immutable_snapshot(received_delivery):
    call, _, auth, docs = received_delivery
    for name, changed in (
        ("snapshot", {"status": "pending"}), ("snapshot", {"link_id": "other"}),
        ("snapshot", {"schema": 1}), ("snapshot", {"encrypted": False}),
        ("snapshot", {"visibility": "machine-sync"}), ("snapshot", {"source_username": "carla"}),
        ("snapshot", {"target_client_id": "empresa-c"}), ("snapshot", {"sync_direction": "target_to_source"}),
        ("snapshot", {"snapshot_id": "a" * 64 + "__" + "1" * 32}),
        ("chunk", {"client_id": "empresa-c"}), ("chunk", {"scope": "vendas"}),
        ("chunk", {"index": 1}), ("chunk", {"bundle_id": "a" * 64 + "__" + "1" * 32}),
    ):
        path, original = docs[name]
        assert call("PATCH", path, {**original, **changed}).ok
        assert call("GET", docs["chunk"][0], auth=auth).status_code == 403, (name, changed)
        assert call("PATCH", path, original).ok
    path, original = docs["pointer"]
    assert call("PATCH", path, {**original, "visibility": "machine-sync"}).ok
    assert call("GET", path, auth=auth).status_code == 403


def test_own_snapshot_chunks_and_transaction_but_no_other_scope_or_user(api):
    call, user, grant, grant_id, auth, base = api
    pointer = grant["scope_pointers"]["cadastro"]
    snapshot = pointer + "__" + "1" * 32
    metadata = {"id": pointer, "pointer_id": pointer, "client_id": "empresa-a", "scope": "cadastro"}
    chunk = {"pointer_id": pointer, "bundle_id": snapshot, "client_id": "empresa-a", "scope": "cadastro", "data": "encrypted"}
    assert call("GET", f"jk_sistema_shared_sync/{pointer}", auth=auth).status_code == 404
    assert call("PATCH", f"jk_sistema_shared_sync/{pointer}", metadata, auth).ok
    assert call("PATCH", f"jk_sistema_shared_sync/{snapshot}", {**metadata, "id": snapshot}, auth).ok
    assert call("PATCH", f"jk_sistema_shared_sync_chunks/{snapshot}_00000", chunk, auth).ok
    assert call("GET", f"jk_sistema_shared_sync_chunks/{snapshot}_00000", auth=auth).ok
    for other in (resource_hash("shared-sync-machine", "empresa-a", "bia", "cadastro"),
                  resource_hash("shared-sync-machine", "empresa-b", "ana", "cadastro"),
                  resource_hash("shared-sync-machine", "empresa-a", "ana", "vendas")):
        assert call("PATCH", f"jk_sistema_shared_sync/{other}", {**metadata, "pointer_id": other}, auth).status_code == 403
        assert call("GET", f"jk_sistema_shared_sync/{other}", auth=auth).status_code == 403
    assert call("PATCH", f"jk_sistema_shared_sync/{pointer}", {**metadata, "client_id": "empresa-b"}, auth).status_code == 403
    # Commit both pointer documents atomically with normal user authentication.
    prefix = f"projects/{PROJECT}/databases/(default)/documents"
    writes = [{"update": {"name": f"{prefix}/jk_sistema_shared_sync/{item}",
                            "fields": {key: value(val) for key, val in metadata.items()}}}
              for item in (pointer, pointer + "__v2_authority")]
    committed = requests.post(base + ":commit", json={"writes": writes},
                              headers={"Authorization": f"Bearer {auth}"}, timeout=20)
    assert committed.ok, committed.text


@pytest.mark.parametrize("mutation", [{"active": False}, {"permissions": {"full": True}},
                                      {"machine_ids": ["pc:b"]}, {"client_id": "empresa-b"},
                                      {"valid_until": "01/01/2000"},
                                      {"password_hash": "new-hash", "updated_at": "changed"}])
def test_live_policy_changes_revoke_existing_token(api, mutation):
    call, user, grant, grant_id, auth, base = api
    assert call("PATCH", "jk_sistema_usuarios/ana", {**user, **mutation}).ok
    assert call("GET", f"jk_sistema_firebase_grants/{grant_id}", auth=auth).status_code == 403


def test_expired_grant_and_anonymous_access_fail_closed(api):
    call, user, grant, grant_id, auth, base = api
    expired = {**grant, "expires_at": datetime.fromtimestamp(1, timezone.utc)}
    assert call("PATCH", f"jk_sistema_firebase_grants/{grant_id}", expired).ok
    assert call("GET", f"jk_sistema_firebase_grants/{grant_id}", auth=auth).status_code == 403
    assert requests.get(f"{base}/jk_sistema_firebase_grants/{grant_id}", timeout=20).status_code == 403


def test_keyring_creation_machine_ownership_and_envelopes(api):
    call, user, grant, grant_id, auth, base = api
    key = {"id": grant["keyring_id"], "schema": 1, "kind": "keyring",
           "owner_client_hash": grant["owner_client_hash"], "owner_user_hash": grant["owner_user_hash"],
           "active_key_id": "a" * 16}
    path = "jk_sistema_shared_sync_keyrings/"
    assert call("GET", path + key["id"], auth=auth).status_code == 404
    assert call("PATCH", path + key["id"], key, auth).ok
    assert call("PATCH", path + key["id"], {**key, "active_key_id": "b" * 16}, auth).status_code == 403
    member = {**key, "id": grant["member_id"], "kind": "member", "keyring_id": grant["keyring_id"], "public_key": "public"}
    assert call("PATCH", path + member["id"], member, auth).ok
    other = resource_hash("shared-sync-keyring-member", "empresa-a", "ana", "pc:b")
    assert call("PATCH", path + other, {**member, "id": other}, auth).status_code == 403
    envelope = {**key, "id": "e" * 64, "kind": "envelope", "keyring_id": grant["keyring_id"],
                "member_id": other, "envelope": {"encrypted": "wrapped"}}
    assert call("PATCH", path + envelope["id"], envelope, auth).ok
    assert call("GET", path + envelope["id"], auth=auth).ok
    assert call("PATCH", path + "f" * 64, {**envelope, "id": "f" * 64, "owner_user_hash": "foreign"}, auth).status_code == 403


def test_real_shared_sync_helpers_roundtrip_and_cas_through_rest_sdk(api, monkeypatch):
    import hashlib
    import logging
    import io
    import zipfile
    from types import SimpleNamespace
    from google.api_core.exceptions import Forbidden
    from google.cloud.firestore_v1.services.firestore.transports.rest import FirestoreRestTransport
    from google.oauth2.credentials import Credentials
    from backend.services import shared_sync  # Initialize the real module facade.
    from backend.services import shared_sync_remote as remote, shared_sync_keyring as keys
    from backend.services import firebase_user_session, shared_sync_config
    from fastapi import HTTPException

    call, user, grant, grant_id, auth, base = api
    # Disable the SDK emulator shortcut: it adds Bearer owner and bypasses Rules.
    # Only the transport host changes; real user bearer credentials remain active.
    monkeypatch.delenv("FIRESTORE_EMULATOR_HOST")
    credential = Credentials(token=auth)
    monkeypatch.setattr(firebase_user_session, "FirestoreRestTransport",
        lambda **kwargs: FirestoreRestTransport(host=f"http://{HOST}", **kwargs))
    db = firebase_user_session.UserFirestoreClient(project=PROJECT, credentials=credential)
    with pytest.raises(Forbidden):
        db.collection("jk_sistema_usuarios").document("ana").get(retry=None, timeout=10)

    local_secrets = {}
    session = {"username": "ana", "client_id": "empresa-a", "machine_id": "pc:a", "permissions": user["permissions"]}
    scoped = SimpleNamespace(identity=session, profile=lambda: grant["profile"])
    monkeypatch.setattr(firebase_user_session, "current", lambda *a, **k: scoped)
    for module in (keys, remote, shared_sync_config):
        monkeypatch.setattr(module, "_firebase_db", lambda: db, raising=False)
        monkeypatch.setattr(module, "_firebase_deve_usar", lambda: True, raising=False)
        monkeypatch.setattr(module, "_env_texto", lambda *a: "", raising=False)
        monkeypatch.setattr(module, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(keys, "_shared_sync_keyring_read_secret", lambda target: local_secrets.get(target, ""))
    monkeypatch.setattr(keys, "_shared_sync_keyring_write_secret", lambda target, val: local_secrets.update({target: val}))
    monkeypatch.setattr(remote, "_shared_sync_keyring_key_for_push", keys._shared_sync_keyring_key_for_push)
    monkeypatch.setattr(remote, "_shared_sync_keyring_key_for_pull", keys._shared_sync_keyring_key_for_pull)
    monkeypatch.setattr(remote, "_shared_sync_state_update", lambda *a, **kw: None)
    monkeypatch.setattr(remote, "_shared_sync_state_snapshot_id", lambda *a, **kw: "")
    monkeypatch.setattr(remote, "_shared_sync_state_snapshot_hash", lambda *a, **kw: "")

    scope = "lojas_integracoes"
    pointer = grant["scope_pointers"][scope]
    data = b'[{"id":"store-a","nome":"Teste"}]'
    manifest = {"schema": 2, "scope": scope, "created_at": "2026-09-09T00:00:00Z",
                "file_count": 1, "snapshot_hash": hashlib.sha256(data).hexdigest(),
                "files": [{"relative_path": "lojas_config.json", "size": len(data),
                           "sha256": hashlib.sha256(data).hexdigest()}]}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
        archive.writestr("files/lojas_config.json", data)
    bundle = buffer.getvalue()
    monkeypatch.setattr(remote, "_shared_sync_montar_pacote", lambda *a, **kw: (bundle, manifest, []))
    # The guard's local file conflict analysis is separate; publication still
    # exercises its real remote transaction, existing revisions and contention.
    monkeypatch.setattr(remote, "_shared_sync_validar_push_lojas_integracoes", lambda *a, **kw: None)
    context = {"sessao": session, "machine_id": "pc:a"}
    result = remote._shared_sync_push_scope("empresa-a", scope, session, "pc:a", bundle_id=pointer, key_context=context)
    assert result["success"]
    meta = remote._shared_sync_remote_meta_by_id(pointer, strict=True)
    assert meta["_guard_pointer_id"] == pointer + "__v2_authority"
    restored, restored_meta = remote._shared_sync_obter_bundle_por_id(pointer, meta=meta, key_context=context)
    assert restored == bundle and restored_meta["encrypted"] is True
    # Real constrained queries used for cleanup/history must pass Rules.
    snapshots = list(remote._shared_sync_user_query(db.collection("jk_sistema_shared_sync"), "pointer_id", pointer).stream())
    chunks = list(remote._shared_sync_user_query(db.collection("jk_sistema_shared_sync_chunks"), "bundle_id", meta["snapshot_id"]).stream())
    assert len(snapshots) >= 3 and chunks
    with pytest.raises(HTTPException) as stale:
        remote._shared_sync_publicar_pointer_cas(db, pointer, meta, None)
    assert stale.value.status_code == 409
    assert remote._shared_sync_remote_meta_by_id(pointer, strict=True)["snapshot_id"] == meta["snapshot_id"]
