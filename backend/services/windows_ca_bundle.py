"""Prepare the Windows CA bundle used by the backend's HTTPS clients."""

import hashlib
import os
from pathlib import Path
import ssl
import tempfile


def _bundle_com_certificados_windows(base: bytes) -> bytes:
    certificados = set()
    for store_name in ("ROOT", "CA"):
        try:
            entradas = ssl.enum_certificates(store_name)
        except OSError:
            continue
        for certificado, formato, confianca in entradas:
            if formato != "x509_asn":
                continue
            if confianca is True or ssl.Purpose.SERVER_AUTH.oid in (confianca or ()):
                certificados.add(certificado)
    partes = [base, b"\n"]
    for cert in sorted(certificados):
        partes.append(ssl.DER_cert_to_PEM_cert(cert).encode("ascii"))
    return b"".join(partes)


def _publicar_bundle(conteudo: bytes) -> Path:
    from filelock import FileLock

    local = os.environ.get("LOCALAPPDATA")
    pasta_local = Path(local) if local and Path(local).is_absolute() else Path.home() / "AppData" / "Local"
    pasta = pasta_local / "JK Sistema Cliente" / "certificados"
    pasta.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(conteudo).hexdigest()
    destino = pasta / f"ca-bundle-{digest}.pem"
    with FileLock(str(destino) + ".lock", timeout=5):
        try:
            if destino.stat().st_size == len(conteudo) and destino.read_bytes() == conteudo:
                return destino
        except FileNotFoundError:
            pass

        arquivo = tempfile.NamedTemporaryFile(dir=pasta, prefix=".ca-bundle-", suffix=".tmp", delete=False)
        temporario = Path(arquivo.name)
        try:
            with arquivo:
                arquivo.write(conteudo)
                arquivo.flush()
                os.fsync(arquivo.fileno())
            os.replace(temporario, destino)
        finally:
            temporario.unlink(missing_ok=True)
    return destino


def configurar_ca_bundle_windows() -> None:
    if os.name != "nt" or os.environ.get("JK_DISABLE_WINDOWS_CA_BUNDLE") == "1":
        return
    try:
        import certifi

        caminho_certifi = Path(certifi.where()).resolve(strict=True)
        base = caminho_certifi.read_bytes()
    except (ImportError, OSError, RuntimeError):
        return
    try:
        caminho = _publicar_bundle(_bundle_com_certificados_windows(base))
    except (OSError, ValueError, AttributeError, RuntimeError, ImportError):
        caminho = caminho_certifi
    variaveis_ca = (
        "JK_CA_BUNDLE",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
    )
    for chave in variaveis_ca:
        os.environ[chave] = str(caminho)
