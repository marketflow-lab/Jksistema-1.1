"""Behavior of the recipient's link list through the Shared Sync HTTP routes."""

import logging

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.routers.shared_sync import create_shared_sync_router
from backend.services import firebase_user_session, shared_sync_user_endpoints
from backend.services import shared_sync_user_identity, shared_sync_user_links
from backend.services.shared_sync_context import get_tenant_id

RECIPIENT = {"username": "destino", "client_id": "empresa-b"}


class Snapshot:
    def __init__(self, data):
        self.id = data["id"]
        self._data = data

    def to_dict(self):
        return dict(self._data)


class Query:
    def __init__(self, records, failure=False, filters=()):
        self.records = records
        self.failure = failure
        self.filters = filters

    def where(self, *, filter):
        return Query(self.records, self.failure, (*self.filters, filter))

    def stream(self, *, retry, timeout):
        assert len(self.filters) == 2
        if self.failure:
            raise TimeoutError("unavailable")
        return (
            Snapshot(record)
            for record in self.records
            if all(record.get(rule.field_path) == rule.value for rule in self.filters)
        )


class Firestore:
    def __init__(self):
        self.records = []
        self.failure = False

    def collection(self, name):
        assert name == "jk_sistema_shared_sync_user_links"
        return Query(self.records, self.failure)


@pytest.fixture
def recipient_client(monkeypatch):
    firestore = Firestore()
    monkeypatch.setattr(firebase_user_session, "current", lambda: object())
    monkeypatch.setattr(shared_sync_user_identity, "_firebase_db", lambda: firestore, raising=False)
    monkeypatch.setattr(shared_sync_user_identity, "_firebase_call_timeout_seconds", lambda: 5, raising=False)
    monkeypatch.setattr(shared_sync_user_identity, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(
        shared_sync_user_identity, "_firebase_shared_sync_user_links_collection_name",
        lambda: "jk_sistema_shared_sync_user_links",
    )
    monkeypatch.setattr(shared_sync_user_links, "_firebase_deve_usar", lambda: True, raising=False)

    def unexpected_read(*args, **kwargs):
        pytest.fail("A sessão restrita não pode consultar diretório, convites legados, snapshots ou vínculos locais.")

    monkeypatch.setattr(shared_sync_user_endpoints, "_listar_usuarios_admin_sql", unexpected_read, raising=False)
    monkeypatch.setattr(shared_sync_user_links, "_shared_sync_invites_all", unexpected_read)
    monkeypatch.setattr(shared_sync_user_endpoints, "_shared_sync_get_link", unexpected_read)
    monkeypatch.setattr(shared_sync_user_links, "_shared_sync_link_sync_status_public", unexpected_read)
    monkeypatch.setattr(shared_sync_user_identity, "_shared_sync_links_local_read", unexpected_read)

    def session(authorization, client_id):
        assert authorization == "Bearer fixture" and client_id == RECIPIENT["client_id"]
        return RECIPIENT

    monkeypatch.setattr(shared_sync_user_endpoints, "_shared_sync_session", session)
    app = FastAPI()
    app.include_router(create_shared_sync_router())
    app.dependency_overrides[get_tenant_id] = lambda: RECIPIENT["client_id"]
    with TestClient(app, headers={"Authorization": "Bearer fixture"}) as client:
        yield client, firestore


def test_recipient_sees_link_from_other_client_after_refresh(recipient_client):
    client, firestore = recipient_client
    url = "/api/shared-sync/user-shares"

    source = {
        "source_username": "origem",
        "source_client_id": "empresa-a",
        "source_name": "Remetente de teste",
        "target_username": RECIPIENT["username"],
        "target_client_id": RECIPIENT["client_id"],
        "active": True,
        "scopes": ["cadastro"],
        "message": "Mensagem para o destinatário",
    }
    firestore.records.extend([
        {**source, "id": "owned-by-another-company", "target_client_id": "empresa-c"},
        {**source, "id": "owned-by-a-coworker", "target_username": "colega"},
    ])
    assert client.get(url).json()["links"] == []

    firestore.records.append({**source, "id": "received"})
    firestore.records.append({
        **source,
        "id": "sent",
        "source_username": RECIPIENT["username"],
        "source_client_id": RECIPIENT["client_id"],
        "target_username": "terceiro",
        "target_client_id": "empresa-c",
    })
    response = client.get(url)
    assert response.status_code == 200
    data = response.json()
    links = {link["id"]: link for link in data["links"]}
    assert data["restricted"] is True
    assert set(links) == {"received", "sent"}
    assert links["received"]["source_name"] == source["source_name"]
    assert links["received"]["message"] == source["message"]
    assert links["received"]["direction"] == "target"
    assert links["received"]["scopes"] == ["cadastro"]
    assert links["received"]["can_push"] is False
    assert links["received"]["can_pull"] is False
    assert links["sent"]["direction"] == "source"
    assert client.get("/api/shared-sync/users").json()["users"] == []


def test_firestore_failure_never_reports_zero_links_as_success(recipient_client):
    client, firestore = recipient_client
    firestore.failure = True
    response = client.get("/api/shared-sync/user-shares")
    assert response.status_code == 503
    assert "Atualizar" in response.json()["detail"]


@pytest.mark.parametrize(("method", "suffix", "payload"), [
    ("PUT", "", {"active": False}),
    ("POST", "/preview", {"direction": "pull", "scopes": ["cadastro"]}),
    ("POST", "/pull", {"operation_id": "operation", "scopes": ["cadastro"]}),
])
def test_restricted_session_cannot_modify_or_transfer_from_received_link(recipient_client, method, suffix, payload):
    client, _ = recipient_client
    response = client.request(method, f"/api/shared-sync/user-shares/links/received{suffix}", json=payload)
    assert response.status_code == 403
    assert "somente consultar" in response.json()["detail"]
