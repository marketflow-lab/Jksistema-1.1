from __future__ import annotations

import os
import ssl
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import certifi
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.services import windows_ca_bundle


CA_ENV_KEYS = (
    "JK_CA_BUNDLE", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE", "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
)


class WindowsOS:
    name = "nt"

    def __getattr__(self, key):
        return getattr(os, key)


def synthetic_ca(name):
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.now(timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    return certificate.public_bytes(serialization.Encoding.DER)


def trusted_certificates(path):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=str(path))
    return set(context.get_ca_certs(binary_form=True))


@pytest.fixture
def sources(tmp_path, monkeypatch):
    base = synthetic_ca("Test certifi")
    windows = synthetic_ca("Test Windows")
    certifi_file = tmp_path / "certifi.pem"
    certifi_file.write_text(ssl.DER_cert_to_PEM_cert(base), encoding="ascii")
    stores = {"ROOT": [(windows, "x509_asn", True)], "CA": []}
    monkeypatch.setattr(windows_ca_bundle, "os", WindowsOS())
    monkeypatch.setattr(certifi, "where", lambda: str(certifi_file))
    monkeypatch.setattr(ssl, "enum_certificates", stores.__getitem__, raising=False)
    local_app_data = tmp_path / "local"
    local_app_data.mkdir()
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    monkeypatch.delenv("JK_DISABLE_WINDOWS_CA_BUNDLE", raising=False)
    for key in CA_ENV_KEYS:
        monkeypatch.setenv(key, str(tmp_path / "previous.pem"))
    return base, windows, stores


def test_active_tls_paths_survive_temp_cleanup(tmp_path, monkeypatch, sources):
    base, windows, _ = sources
    with tempfile.TemporaryDirectory(dir=tmp_path) as transient:
        monkeypatch.setattr(tempfile, "tempdir", transient)
        monkeypatch.setenv("TEMP", transient)
        monkeypatch.setenv("TMP", transient)
        windows_ca_bundle.configurar_ca_bundle_windows()
        paths = {Path(os.environ[key]) for key in CA_ENV_KEYS}
    assert len(paths) == 1
    bundle = paths.pop()
    assert trusted_certificates(bundle) == {base, windows}


def test_simultaneous_startups_publish_a_complete_tls_bundle(sources):
    base, windows, _ = sources
    workers = 4
    start = threading.Barrier(workers)

    def configure():
        start.wait(timeout=10)
        windows_ca_bundle.configurar_ca_bundle_windows()
        bundle = Path(os.environ["REQUESTS_CA_BUNDLE"])
        return bundle, trusted_certificates(bundle)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(configure) for _ in range(workers)]
        results = [future.result() for future in futures]
    assert len({path for path, _ in results}) == 1
    assert all(certs == {base, windows} for _, certs in results)


def test_changed_cache_of_the_same_size_is_repaired(sources):
    base, windows, _ = sources
    windows_ca_bundle.configurar_ca_bundle_windows()
    bundle = Path(os.environ["REQUESTS_CA_BUNDLE"])
    bundle.write_bytes(b"?" * bundle.stat().st_size)

    windows_ca_bundle.configurar_ca_bundle_windows()

    assert Path(os.environ["REQUESTS_CA_BUNDLE"]) == bundle
    assert trusted_certificates(bundle) == {base, windows}


def test_failed_replacement_preserves_bundle_used_by_running_clients(sources, monkeypatch):
    base, windows, stores = sources
    windows_ca_bundle.configurar_ca_bundle_windows()
    active = Path(os.environ["REQUESTS_CA_BUNDLE"])
    stores["CA"].append((synthetic_ca("Replacement"), "x509_asn", True))

    attempts = []

    def fail_flush(fd):
        attempts.append(fd)
        raise OSError("Test filesystem cannot flush the new bundle")

    monkeypatch.setattr(windows_ca_bundle.os, "fsync", fail_flush)
    windows_ca_bundle.configurar_ca_bundle_windows()
    assert attempts
    assert trusted_certificates(active) == {base, windows}
    for key in CA_ENV_KEYS:
        assert trusted_certificates(Path(os.environ[key])) == {base}
