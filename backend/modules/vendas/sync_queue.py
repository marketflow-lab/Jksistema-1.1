"""Local, tenant-scoped durable work queue. This module never calls a data source.

Day acknowledgements are written only after the caller has committed the entire
day. Replaying an expired lease must therefore remain idempotent in the caller.
Closed days are reused across cycles for the same store. Only an explicit
resynchronization starts a new review of already confirmed historical days.
Only counts, dates and queue metadata are stored; callers sanitize error messages.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .sync_config import BLING_RATE_LIMIT_MESSAGE, BLING_RECONNECT_MESSAGE, MAX_CONCURRENT_ACCOUNTS, UNKNOWN_ACCOUNT_ID


INTERVAL_SECONDS = 15 * 60
HISTORY_INTERVAL_SECONDS = 24 * 60 * 60
try:
    SYNC_TIMEZONE = ZoneInfo("America/Sao_Paulo")
except ZoneInfoNotFoundError:
    SYNC_TIMEZONE = dt.timezone(dt.timedelta(hours=-3))


def _time(value=None):
    if isinstance(value, dt.datetime):
        return value.replace(tzinfo=value.tzinfo or dt.timezone.utc).timestamp()
    return time.time() if value is None else float(value)


def _date(value):
    text = str(value)
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        raise ValueError("Data invalida. Use YYYY-MM-DD.")
    return dt.date.fromisoformat(text)


def _iso(value):
    return dt.datetime.fromtimestamp(value, dt.timezone.utc).isoformat() if value is not None else None


def _checkpoint(value):
    if not isinstance(value, dict):
        return {}
    output = {}
    count = value.get("documentos_salvos")
    if isinstance(count, int) and count >= 0:
        output["documentos_salvos"] = count
    for key in ("ultimo_tipo", "ultimo_id"):
        item = str(value.get(key) or "")
        if re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", item):
            output[key] = item
    try:
        timestamp = dt.datetime.fromisoformat(str(value.get("atualizado_em", "")))
        output["atualizado_em"] = timestamp.isoformat()
    except ValueError:
        pass
    return output


class SyncQueue:
    def __init__(self, client_id, *, tenant_path=None):
        self.client_id = str(client_id or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]+", self.client_id):
            raise ValueError("Cliente invalido para a fila de sincronizacao.")
        if tenant_path is None:
            from .dependencies import get_tenant_path
            tenant_path = get_tenant_path(self.client_id)
        root = Path(tenant_path)
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "vendas_sync_queue.db"
        with self._connection() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS tenant (client_id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS store_sources (
                    store_id TEXT PRIMARY KEY, connection_identity TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, signature TEXT NOT NULL, store_id TEXT NOT NULL,
                    loja TEXT NOT NULL, data_inicio TEXT NOT NULL, data_fim TEXT NOT NULL,
                    forcar_resync INTEGER NOT NULL, automatico INTEGER NOT NULL,
                    kind TEXT NOT NULL, requires_session INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'queued',
                    attempts INTEGER NOT NULL DEFAULT 0, next_attempt REAL,
                    last_error TEXT, owner TEXT, lease_until REAL,
                    created_at REAL NOT NULL, updated_at REAL NOT NULL, completed_at REAL
                );
                CREATE INDEX IF NOT EXISTS jobs_store_status ON jobs(store_id, status);
                CREATE INDEX IF NOT EXISTS jobs_store_created ON jobs(store_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs(status, created_at);
                CREATE UNIQUE INDEX IF NOT EXISTS jobs_pending_signature
                    ON jobs(signature) WHERE status != 'complete';
                CREATE TABLE IF NOT EXISTS connection_alert_ack (
                    job_id TEXT PRIMARY KEY REFERENCES jobs(id),
                    error_signature TEXT NOT NULL, verified_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS days (
                    job_id TEXT NOT NULL REFERENCES jobs(id), day TEXT NOT NULL,
                    result TEXT NOT NULL, completed_at REAL NOT NULL,
                    collection_started_at REAL,
                    database_name TEXT,
                    PRIMARY KEY(job_id, day)
                );
                CREATE INDEX IF NOT EXISTS days_by_day ON days(day);
                CREATE TABLE IF NOT EXISTS plans (
                    store_id TEXT PRIMARY KEY, loja TEXT NOT NULL, enabled INTEGER NOT NULL,
                    data_inicio TEXT NOT NULL, data_fim TEXT NOT NULL,
                    forcar_resync INTEGER NOT NULL, requires_session INTEGER NOT NULL DEFAULT 0,
                    next_due REAL NOT NULL,
                    last_success REAL, last_success_day TEXT, history_cursor TEXT NOT NULL,
                    history_next_due REAL NOT NULL
                );
            """)
            conn.execute("BEGIN IMMEDIATE")
            day_columns = {row["name"] for row in conn.execute("PRAGMA table_info(days)")}
            if "collection_started_at" not in day_columns:
                conn.execute("ALTER TABLE days ADD COLUMN collection_started_at REAL")
            if "database_name" not in day_columns:
                conn.execute("ALTER TABLE days ADD COLUMN database_name TEXT")
            job_columns = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
            for name, definition in (
                ("account_id", "TEXT"),
                ("waiting_since", "REAL"),
                ("consecutive_failures", "INTEGER NOT NULL DEFAULT 0"),
                ("batch_number", "INTEGER NOT NULL DEFAULT 0"),
            ):
                if name not in job_columns:
                    conn.execute(f"ALTER TABLE jobs ADD COLUMN {name} {definition}")
            if "rate_limited_until" not in job_columns:
                conn.execute("ALTER TABLE jobs ADD COLUMN rate_limited_until REAL")
                # Legacy queues stored only the sanitized message and retry time.
                conn.execute("""UPDATE jobs SET rate_limited_until = CASE
                    WHEN status = 'retry' THEN COALESCE(next_attempt, 0) ELSE 0 END
                    WHERE last_error = ? AND status != 'complete'""", (BLING_RATE_LIMIT_MESSAGE,))
                conn.execute("""CREATE INDEX IF NOT EXISTS jobs_rate_limited_until ON jobs(rate_limited_until)
                    WHERE rate_limited_until IS NOT NULL""")
            if "reconnect_check_at" not in job_columns:
                conn.execute("ALTER TABLE jobs ADD COLUMN reconnect_check_at REAL")
                # Older versions retried each period separately after a definitive 401.
                # Preserve a verified recovery, manual pauses, and work already leased.
                for row in conn.execute("""SELECT j.*, a.error_signature AS acknowledged
                    FROM jobs j LEFT JOIN connection_alert_ack a ON a.job_id = j.id
                    WHERE j.status = 'retry' AND j.last_error = ?""", (BLING_RECONNECT_MESSAGE,)).fetchall():
                    if row["acknowledged"] != self._error_signature(row):
                        conn.execute("""UPDATE jobs SET status = 'blocked',
                            reconnect_check_at = COALESCE(next_attempt, 0), next_attempt = NULL
                            WHERE id = ?""", (row["id"],))
            conn.execute("""CREATE TABLE IF NOT EXISTS sync_revision (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1), value INTEGER NOT NULL)""")
            conn.execute("INSERT OR IGNORE INTO sync_revision (singleton, value) VALUES (1, 0)")
            revision_columns = {row["name"] for row in conn.execute("PRAGMA table_info(sync_revision)")}
            if "batch_number" not in revision_columns:
                conn.execute("ALTER TABLE sync_revision ADD COLUMN batch_number INTEGER NOT NULL DEFAULT 0")
            if conn.execute("SELECT batch_number FROM sync_revision").fetchone()[0] == 0:
                number = max(1, conn.execute("SELECT COALESCE(MAX(batch_number), 0) FROM jobs").fetchone()[0])
                if conn.execute("SELECT 1 FROM jobs LIMIT 1").fetchone():
                    conn.execute("UPDATE sync_revision SET batch_number = ?", (number,))
                    conn.execute("""UPDATE jobs SET batch_number = ? WHERE batch_number = 0
                        AND status IN ('queued', 'running', 'retry', 'blocked')""", (number,))
            tenant = conn.execute("SELECT client_id FROM tenant").fetchone()
            if tenant is not None and tenant[0] != self.client_id:
                raise ValueError("A fila pertence a outro cliente.")
            if tenant is None:
                conn.execute("INSERT INTO tenant VALUES (?)", (self.client_id,))
            conn.execute("""CREATE TABLE IF NOT EXISTS connection_check_state (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
                requested_generation INTEGER NOT NULL DEFAULT 0,
                completed_generation INTEGER NOT NULL DEFAULT 0,
                claimed_generation INTEGER NOT NULL DEFAULT 0,
                requires_session INTEGER NOT NULL DEFAULT 0,
                owner TEXT, lease_until REAL
            )""")
            if conn.execute("SELECT 1 FROM connection_check_state").fetchone() is None:
                pending = conn.execute("""SELECT 1 FROM jobs
                    WHERE status NOT IN ('complete', 'paused') LIMIT 1""").fetchone()
                generation = int(bool(pending) and self._has_connection_alerts(conn))
                requires_session = bool(generation and conn.execute("""SELECT 1 FROM jobs
                    WHERE status != 'complete' AND requires_session = 1
                    AND (status != 'paused' OR last_error IS NOT NULL) LIMIT 1""").fetchone())
                conn.execute("""INSERT INTO connection_check_state
                    (singleton, requested_generation, requires_session) VALUES (1, ?, ?)""",
                             (generation, int(requires_session)))
            conn.commit()

    @contextmanager
    def _connection(self):
        conn = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA synchronous = FULL")
        try:
            yield conn
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    @contextmanager
    def _transaction(self):
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()

    @contextmanager
    def _history_gate(self, *, timeout):
        # This separate SQLite lock is released by the OS after a crash. It
        # must always precede queue transactions, and must never be acquired
        # by ownership checks while a collector holds business/checkpoint locks.
        conn = sqlite3.connect(self.path.with_name("vendas_history_gate.db"),
                               timeout=timeout, isolation_level=None)
        try:
            try:
                conn.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                code = getattr(exc, "sqlite_errorcode", 0) & 0xff
                if timeout == 0 and code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                    yield False
                    return
                raise
            yield True
        finally:
            conn.rollback()
            conn.close()

    @contextmanager
    def history_reset_guard(self):
        """Exclude new collection leases until history cleanup has finished."""
        with self._history_gate(timeout=30):
            yield

    def _job(self, conn, job_id, detailed=True):
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            raise ValueError("Sincronizacao nao encontrada.")
        job = dict(row)
        job.pop("reconnect_check_at", None)
        job.pop("rate_limited_until", None)
        job["job_id"] = job["cycle_id"] = job["id"]
        job["forcar_resync"] = bool(job["forcar_resync"])
        job["automatico"] = bool(job["automatico"])
        job["requires_session"] = bool(job["requires_session"])
        job["dias_total"] = (_date(job["data_fim"]) - _date(job["data_inicio"])).days + 1
        columns = "day, result" if detailed else "day"
        days = conn.execute(f"SELECT {columns} FROM days WHERE job_id = ? ORDER BY day", (job_id,)).fetchall()
        job["dias_concluidos"] = [row["day"] for row in days]
        if detailed:
            job["resultados_dias"] = {row["day"]: json.loads(row["result"]) for row in days}
        latest = conn.execute("SELECT result FROM days WHERE job_id = ? ORDER BY completed_at DESC, day DESC LIMIT 1",
                              (job_id,)).fetchone()
        job["checkpoint"] = json.loads(latest[0]).get("checkpoint", {}) if latest else {}
        return job

    @staticmethod
    def _closed_day(row, now):
        # Old records did not record the collection start. A job created after
        # the day ended is the only conservative evidence available for them.
        try:
            started = row["collection_started_at"]
            completed = row["completed_at"]
            if not (math.isfinite(started) and math.isfinite(completed)
                    and started <= completed <= now):
                return False
            return row["day"] < str(dt.datetime.fromtimestamp(started, SYNC_TIMEZONE).date())
        except (TypeError, ValueError, OverflowError, OSError):
            return False

    @staticmethod
    def _current_day_attempt(row, today, now):
        try:
            started, completed = row["collection_started_at"], row["completed_at"]
            return (row["day"] == today and math.isfinite(started) and math.isfinite(completed)
                    and started <= completed <= now
                    and str(dt.datetime.fromtimestamp(started, SYNC_TIMEZONE).date()) == today)
        except (TypeError, ValueError, OverflowError, OSError):
            return False

    def _confirmed_days(self, conn, store_id, start, end, now):
        rows = conn.execute("""SELECT d.day, d.result, d.completed_at, d.database_name,
                COALESCE(d.collection_started_at, source.created_at) AS collection_started_at
            FROM days d JOIN jobs source ON source.id = d.job_id
            WHERE source.store_id = ? AND d.day BETWEEN ? AND ? AND d.completed_at <= ?
            ORDER BY d.completed_at DESC""", (store_id, start, end, now)).fetchall()
        confirmed = {}
        for row in rows:
            if row["day"] not in confirmed and self._closed_day(row, now):
                confirmed[row["day"]] = row
        return confirmed

    @staticmethod
    def _current_day_confirmations(conn, today, midnight, now):
        """Use committed work for the local date, including a valid empty day."""
        return dict(conn.execute("""
            SELECT j.store_id, MAX(d.completed_at)
            FROM days d JOIN jobs j ON j.id = d.job_id
            WHERE d.day = ? AND d.collection_started_at >= ?
                AND d.collection_started_at <= d.completed_at AND d.completed_at <= ?
            GROUP BY j.store_id
        """, (str(today), midnight, now)))

    def _reuse_completed_days(self, conn, job_id, now):
        job = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        today = str(dt.datetime.fromtimestamp(now, SYNC_TIMEZONE).date())
        own_days = conn.execute("""SELECT day, completed_at,
                COALESCE(collection_started_at, ?) AS collection_started_at
            FROM days WHERE job_id = ?""", (job["created_at"], job_id)).fetchall()
        # An attempt may retain its provisional acknowledgement for today.
        # Once that date closes, a collection started during it is incomplete.
        expired = [(job_id, row["day"]) for row in own_days
                   if not self._closed_day(row, now)
                   and not self._current_day_attempt(row, today, now)]
        conn.executemany("DELETE FROM days WHERE job_id = ? AND day = ?", expired)
        if job["forcar_resync"]:
            return
        confirmed = self._confirmed_days(
            conn, job["store_id"], job["data_inicio"], min(job["data_fim"], today), now,
        )
        # Preserve original evidence across every inheritance, including the
        # start of enumeration; neither a later job nor midnight can renew it.
        conn.executemany("""INSERT OR IGNORE INTO days
            (job_id, day, result, completed_at, collection_started_at, database_name)
            VALUES (?, ?, ?, ?, ?, ?)""",
            [(job_id, row["day"], row["result"], row["completed_at"], row["collection_started_at"], row["database_name"])
             for row in confirmed.values()])

    def refresh_job_coverage(self, job_id, owner, *, now=None):
        """Refresh a worker snapshot after local business data was checked."""
        with self._transaction() as conn:
            now = _time(now)
            self._require_owner(conn, job_id, owner, now)
            self._reuse_completed_days(conn, job_id, now)
            return self._job(conn, job_id)

    def invalidate_store_days(self, store_id, data_inicio=None, data_fim=None, *, now=None):
        """Forget coverage when the caller removes or loses committed data.

        The caller coordinates business-data deletion and running workers. This
        method retains jobs and leases so the current worker can fill the gaps.
        """
        store_id = str(store_id or "").strip()
        if not store_id:
            raise ValueError("Identificador estavel da loja e obrigatorio.")
        start = str(_date(data_inicio)) if data_inicio is not None else "0001-01-01"
        end = str(_date(data_fim)) if data_fim is not None else "9999-12-31"
        if start > end:
            raise ValueError("Data inicial nao pode ser maior que a data final.")
        with self._transaction() as conn:
            now = _time(now)
            return self._invalidate_store_days(conn, store_id, start, end, now)

    @staticmethod
    def _invalidate_store_days(conn, store_id, start, end, now):
        deleted = conn.execute("""DELETE FROM days WHERE day BETWEEN ? AND ?
            AND job_id IN (SELECT id FROM jobs WHERE store_id = ?)""", (start, end, store_id)).rowcount
        conn.execute("""UPDATE plans SET last_success_day = NULL, next_due = MIN(next_due, ?)
            WHERE store_id = ?""", (now, store_id))
        return deleted

    def bind_store_source(self, store_id, connection_identity, *, now=None):
        """Invalidate coverage on a known connection change, not token rotation.

        The first binding retains the store's legacy confirmations. An absent
        identity cannot prove an account change and does not create a binding.
        """
        store_id = str(store_id or "").strip()
        identity = str(connection_identity or "").strip()
        if not store_id:
            raise ValueError("Identificador estavel da loja e obrigatorio.")
        if not identity:
            return False
        if not re.fullmatch(r"[0-9a-f]{64}", identity):
            raise ValueError("Identidade publica da conexao invalida.")
        with self._transaction() as conn:
            row = conn.execute("SELECT connection_identity FROM store_sources WHERE store_id = ?",
                               (store_id,)).fetchone()
            changed = row is not None and row[0] != identity
            if changed:
                self._invalidate_store_days(conn, store_id, "0001-01-01", "9999-12-31", _time(now))
            conn.execute("""INSERT INTO store_sources VALUES (?, ?) ON CONFLICT(store_id)
                DO UPDATE SET connection_identity = excluded.connection_identity""", (store_id, identity))
            return changed

    @staticmethod
    def _database_name(value):
        if value is None:
            return None
        if (not isinstance(value, str) or value != value.strip() or len(value) <= 3
                or not value.lower().endswith(".db")
                or re.search(r'[\\/:<>"|?*\x00-\x1f]', value)):
            raise ValueError("Nome do banco deve ser apenas o arquivo .db, sem caminho.")
        return value

    def missing_database_days(self, store_id, available_names, *, now=None):
        """Return days whose latest known committed database no longer exists."""
        store_id = str(store_id or "").strip()
        if not store_id:
            raise ValueError("Identificador estavel da loja e obrigatorio.")
        available = {self._database_name(name).casefold() for name in available_names}
        with self._connection() as conn:
            rows = conn.execute("""SELECT d.day, d.database_name FROM days d
                JOIN jobs source ON source.id = d.job_id
                WHERE source.store_id = ? AND d.completed_at <= ?
                ORDER BY d.completed_at DESC, source.created_at DESC""", (store_id, _time(now))).fetchall()
        latest = {}
        for row in rows:
            latest.setdefault(row["day"], row["database_name"])
        missing = []
        for day, database in latest.items():
            if database is None:
                continue
            try:
                name = self._database_name(database)
            except ValueError:
                # Invalid local metadata cannot prove that committed data exists.
                missing.append(day)
                continue
            if name.casefold() not in available:
                missing.append(day)
        return sorted(missing)

    @staticmethod
    def _current_batch(conn):
        number = conn.execute("SELECT batch_number FROM sync_revision WHERE singleton = 1").fetchone()[0]
        if not conn.execute("SELECT 1 FROM jobs WHERE status IN ('queued', 'running', 'retry', 'blocked') LIMIT 1").fetchone():
            number += 1
            conn.execute("UPDATE sync_revision SET batch_number = ? WHERE singleton = 1", (number,))
        return number

    def _enqueue(self, conn, store_id, loja, start, end, force, automatic, kind, now, requires_session=False,
                 batch_number=None):
        batch_number = self._current_batch(conn) if batch_number is None else batch_number
        identity = [store_id, start, end, bool(force)]
        if kind == "history":
            # Preserve existing signatures for queued jobs from older versions.
            identity.append("history")
        signature = hashlib.sha256(json.dumps(identity,
                                             separators=(",", ":")).encode()).hexdigest()
        old = conn.execute("""SELECT id, status, reconnect_check_at, requires_session FROM jobs
            WHERE signature = ? AND status != 'complete'""",
                           (signature,)).fetchone()
        if old:
            conn.execute("UPDATE jobs SET batch_number = ? WHERE id = ?", (batch_number, old["id"]))
            if (old["status"] == "blocked" and old["reconnect_check_at"] is not None
                    and bool(old["requires_session"]) == bool(requires_session)):
                # Explicit requests also schedule a connection check. Keep the
                # collection parked until the provider confirms this store.
                conn.execute("UPDATE jobs SET loja = ?, automatico = ? WHERE id = ?",
                             (loja, int(automatic), old["id"]))
            elif old["status"] != "running":
                conn.execute("""UPDATE jobs SET status = 'queued', next_attempt = ?,
                    owner = NULL, lease_until = NULL, reconnect_check_at = NULL, updated_at = ?, loja = ?, automatico = ?,
                    requires_session = ? WHERE id = ?""",
                             (now, now, loja, int(automatic), int(requires_session), old["id"]))
                self._reuse_completed_days(conn, old["id"], now)
            return self._job(conn, old["id"])
        job_id = uuid.uuid4().hex
        conn.execute("""INSERT INTO jobs
            (id, signature, store_id, loja, data_inicio, data_fim, forcar_resync,
             automatico, kind, next_attempt, created_at, updated_at, requires_session, batch_number)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                     (job_id, signature, store_id, loja, start, end, int(force),
                      int(automatic), kind, now, now, now, int(requires_session), batch_number))
        self._reuse_completed_days(conn, job_id, now)
        return self._job(conn, job_id)

    def enqueue(self, store_id, loja, data_inicio, data_fim, forcar_resync=False,
                automatico=False, kind="manual", now=None, requires_session=False,
                verify_connections=False):
        """Update this store's plan and enqueue without discarding earlier jobs.

        An explicit automatico=False disables its plan and pauses automatic jobs;
        the requested matching job is resumed with the existing acknowledgements.
        """
        store_id, loja = str(store_id or "").strip(), str(loja or "").strip()
        if not store_id or not loja:
            raise ValueError("Loja e identificador estavel sao obrigatorios.")
        start, end = _date(data_inicio), _date(data_fim)
        if start > end:
            raise ValueError("Data inicial nao pode ser maior que a data final.")
        if kind not in {"manual", "initial", "recent", "history"}:
            raise ValueError("Tipo de sincronizacao invalido.")
        now = _time(now)
        with self._transaction() as conn:
            batch_number = self._current_batch(conn)
            conn.execute("""INSERT INTO plans
                (store_id, loja, enabled, data_inicio, data_fim, forcar_resync,
                 next_due, history_cursor, history_next_due, requires_session)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(store_id) DO UPDATE SET loja = excluded.loja, enabled = excluded.enabled,
                    data_inicio = MIN(plans.data_inicio, excluded.data_inicio),
                    data_fim = MAX(plans.data_fim, excluded.data_fim),
                    last_success_day = CASE WHEN excluded.data_inicio < plans.data_inicio
                        THEN NULL ELSE plans.last_success_day END,
                    forcar_resync = excluded.forcar_resync,
                    requires_session = excluded.requires_session,
                    next_due = MIN(plans.next_due, excluded.next_due)""",
                         (store_id, loja, int(automatico), str(start), str(end),
                          int(forcar_resync), now, str(start), now, int(requires_session)))
            if not automatico:
                conn.execute("""UPDATE jobs SET status = 'paused', owner = NULL, lease_until = NULL,
                    updated_at = ? WHERE store_id = ? AND automatico = 1 AND status != 'complete'""",
                             (now, store_id))
            else:
                conn.execute("""UPDATE jobs SET status = 'queued', next_attempt = ?, updated_at = ?, batch_number = ?
                    WHERE store_id = ? AND automatico = 1 AND status = 'paused'""", (now, now, batch_number, store_id))
            job = self._enqueue(conn, store_id, loja, str(start), str(end),
                                forcar_resync, automatico, kind, now, requires_session, batch_number=batch_number)
            if verify_connections:
                conn.execute("""UPDATE jobs SET reconnect_check_at = 0 WHERE store_id = ?
                    AND status = 'blocked' AND reconnect_check_at IS NOT NULL""", (store_id,))
                self._request_connection_check(conn, requires_session=requires_session)
            return job

    def claim(self, owner, now=None, lease_seconds=120,
              limit=MAX_CONCURRENT_ACCOUNTS, exclude_store_ids=()):
        if not str(owner or "").strip() or lease_seconds <= 0:
            raise ValueError("Executor e duracao de concessao validos sao obrigatorios.")
        with self._history_gate(timeout=0) as acquired:
            if not acquired:
                return None
            return self._claim(owner, now, lease_seconds, limit, exclude_store_ids)

    @staticmethod
    def _rate_limit_deadlines(conn, now):
        """An active provider cooldown covers the store and known aliases in this tenant."""
        rows = conn.execute("""WITH throttled AS (
                SELECT store_id, account_id, rate_limited_until AS deadline
                FROM jobs WHERE rate_limited_until > ?
            ), affected AS (
                SELECT store_id, deadline FROM throttled
                UNION ALL
                SELECT DISTINCT j.store_id, t.deadline FROM throttled t
                JOIN jobs j ON j.account_id = t.account_id WHERE t.account_id != ?
            )
            SELECT store_id, MAX(deadline) FROM affected GROUP BY store_id""",
            (now, UNKNOWN_ACCOUNT_ID))
        return dict(rows)

    def _claim(self, owner, now, lease_seconds, limit, exclude_store_ids):
        with self._transaction() as conn:
            now = _time(now)
            # Connection recovery is scoped to each store by the worker. An
            # unrelated pending/slow probe must not hold the tenant's collectors.
            active = conn.execute("SELECT store_id, account_id FROM jobs WHERE status = 'running' AND lease_until > ?",
                                  (now,)).fetchall()
            if len(active) >= min(MAX_CONCURRENT_ACCOUNTS, max(0, int(limit))):
                return None
            rows = conn.execute("""SELECT * FROM jobs WHERE
                (status IN ('queued', 'retry') AND COALESCE(next_attempt, 0) <= ?)
                OR (status = 'running' AND COALESCE(lease_until, 0) <= ?)
                ORDER BY created_at, rowid""", (now, now)).fetchall()
            busy = {row["store_id"] for row in active} | {str(value) for value in exclude_store_ids}
            busy.update(self._rate_limit_deadlines(conn, now))
            busy_accounts = {row["account_id"] for row in active if row["account_id"]}
            if UNKNOWN_ACCOUNT_ID in busy_accounts:
                return None
            candidates = []
            for order, row in enumerate(rows):
                if row["store_id"] in busy or row["account_id"] in busy_accounts:
                    continue
                self._reuse_completed_days(conn, row["id"], now)
                day = self._next_pending_day(conn, row, now)
                candidates.append((day or "", -(row["waiting_since"] or row["created_at"]),
                                   -row["created_at"], -order, row))
            row = max(candidates, key=lambda item: item[:4])[-1] if candidates else None
            if row is None:
                return None
            account_id = row["account_id"]
            if account_id == UNKNOWN_ACCOUNT_ID:
                # An outstanding connection check may run beside other stores.
                # For a ready collector, let existing leases drain before admitting
                # another day of lower-priority work. Reserve the empty queue
                # through account resolution so the dispatcher cannot refill it.
                if any(alert["store_id"] == row["store_id"] for alert in self._connection_alert_rows(conn)):
                    account_id = None
                elif active:
                    return None
            # Coverage may have improved while this period waited behind an
            # earlier job for the store. Import before the worker takes its snapshot.
            self._reuse_completed_days(conn, row["id"], now)
            previous = conn.execute("SELECT * FROM jobs WHERE id = ?", (row["id"],)).fetchone()
            acknowledged = conn.execute("SELECT error_signature FROM connection_alert_ack WHERE job_id = ?",
                                        (row["id"],)).fetchone()
            transfer_ack = bool(previous["last_error"] and acknowledged and
                                acknowledged[0] == self._error_signature(previous))
            conn.execute("""UPDATE jobs SET status = 'running', owner = ?, lease_until = ?,
                account_id = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?""",
                         (str(owner), now + lease_seconds, account_id, now, row["id"]))
            job = self._job(conn, row["id"])
            if transfer_ack:
                # Starting collection does not create another provider error.
                # fail_job deletes this acknowledgement on every new failure.
                conn.execute("UPDATE connection_alert_ack SET error_signature = ? WHERE job_id = ?",
                             (self._error_signature(job), job["id"]))
            return job

    @staticmethod
    def _next_pending_day(conn, job, now):
        end = min(_date(job["data_fim"]), dt.datetime.fromtimestamp(now, SYNC_TIMEZONE).date())
        start = _date(job["data_inicio"])
        done = {row[0] for row in conn.execute("SELECT day FROM days WHERE job_id = ?", (job["id"],))}
        while end >= start and str(end) in done:
            end -= dt.timedelta(days=1)
        return str(end) if end >= start else None

    def bind_job_account(self, job_id, owner, account_id, *, now=None):
        """Bind verified provider identity and reject a second collector for it."""
        account_id = str(account_id or "").strip() or UNKNOWN_ACCOUNT_ID
        if len(account_id) > 128:
            raise ValueError("Identidade da conta Bling indisponivel.")
        with self._transaction() as conn:
            now = _time(now)
            job = self._require_owner(conn, job_id, owner, now)
            active = conn.execute("""SELECT account_id FROM jobs WHERE id != ? AND status = 'running'
                AND lease_until > ? AND account_id IS NOT NULL""", (job_id, now)).fetchall()
            busy = any(account_id == UNKNOWN_ACCOUNT_ID or row["account_id"] in (account_id, UNKNOWN_ACCOUNT_ID)
                       for row in active)
            conn.execute("UPDATE jobs SET account_id = ? WHERE store_id = ?", (account_id, job["store_id"]))
            # A new alias can first become identifiable after its job was claimed.
            deadline = self._rate_limit_deadlines(conn, now).get(job["store_id"])
            if busy or deadline is not None:
                conn.execute("""UPDATE jobs SET status = 'queued', owner = NULL, lease_until = NULL,
                    waiting_since = COALESCE(waiting_since, created_at), next_attempt = ?, updated_at = ?
                    WHERE id = ?""", (deadline or now, now, job_id))
                return False
            return True

    def yield_job(self, job_id, owner, *, now=None):
        """Release a successful daily turn without completing or failing the cycle."""
        with self._transaction() as conn:
            now = _time(now)
            self._require_owner(conn, job_id, owner, now)
            conn.execute("""UPDATE jobs SET status = 'queued', owner = NULL, lease_until = NULL,
                next_attempt = ?, waiting_since = ?, updated_at = ? WHERE id = ?""",
                         (now, now, now, job_id))
            return self._job(conn, job_id)

    @staticmethod
    def _owns(conn, job_id, owner, now):
        return conn.execute("""SELECT 1 FROM jobs WHERE id = ? AND owner = ?
            AND status = 'running' AND lease_until > ?""", (job_id, owner, now)).fetchone() is not None

    def owns(self, job_id, owner, now=None):
        with self._connection() as conn:
            row = conn.execute("SELECT owner, status, lease_until FROM jobs WHERE id = ?",
                               (job_id,)).fetchone()
            return bool(row and row["owner"] == owner and row["status"] == "running"
                        and (row["lease_until"] or 0) > _time(now))

    def heartbeat(self, job_id, owner, now=None, lease_seconds=120):
        if lease_seconds <= 0:
            raise ValueError("Duracao de concessao invalida.")
        with self._transaction() as conn:
            now = _time(now)
            if not self._owns(conn, job_id, owner, now):
                return False
            conn.execute("UPDATE jobs SET lease_until = ?, updated_at = ? WHERE id = ?",
                         (now + lease_seconds, now, job_id))
            return True

    def _require_owner(self, conn, job_id, owner, now):
        if not self._owns(conn, job_id, owner, now):
            raise RuntimeError("A sincronizacao foi pausada ou a concessao expirou.")
        return self._job(conn, job_id)

    def complete_day(self, job_id, owner, day, result, now=None, *, collection_started_at=None,
                     database_name=None):
        day = str(_date(day))
        database_name = self._database_name(database_name)
        # Never persist source payloads, credentials or arbitrary tool results.
        counts = {key: int(value) for key, value in (result or {}).items()
                   if key in {"vendas", "notas", "itens", "devolucoes", "total", "notas_entrada_total",
                              "nf_enriquecidas", "nf_pendentes_restantes", "vendas_processadas", "notas_processadas"}
                  and isinstance(value, (int, float)) and math.isfinite(value) and value >= 0}
        checkpoint = _checkpoint((result or {}).get("checkpoint"))
        if checkpoint:
            counts["checkpoint"] = checkpoint
        with self._transaction() as conn:
            now = _time(now)
            job = self._require_owner(conn, job_id, owner, now)
            if not job["data_inicio"] <= day <= job["data_fim"]:
                raise ValueError("Dia fora do periodo da sincronizacao.")
            started = job["created_at"] if collection_started_at is None else _time(collection_started_at)
            if not math.isfinite(started) or started > now:
                raise ValueError("Inicio da coleta invalido para confirmar o dia.")
            inserted = conn.execute("""INSERT OR IGNORE INTO days
                (job_id, day, result, completed_at, collection_started_at, database_name)
                VALUES (?, ?, ?, ?, ?, ?)""", (job_id, day, json.dumps(counts), now, started, database_name))
            if inserted.rowcount:
                conn.execute("UPDATE sync_revision SET value = value + 1 WHERE singleton = 1")
            conn.execute("""UPDATE jobs SET updated_at = ?, consecutive_failures = 0,
                last_error = CASE WHEN rate_limited_until IS NULL THEN last_error ELSE NULL END,
                rate_limited_until = NULL WHERE id = ?""", (now, job_id))
            return self._job(conn, job_id)

    def complete_job(self, job_id, owner, now=None, today=None):
        with self._transaction() as conn:
            now = _time(now)
            today = _date(today) if today is not None else dt.datetime.fromtimestamp(now, SYNC_TIMEZONE).date()
            job = self._require_owner(conn, job_id, owner, now)
            eligible_end = min(_date(job["data_fim"]), today)
            eligible_count = (eligible_end - _date(job["data_inicio"])).days + 1
            if (eligible_count <= 0 or len([day for day in job["dias_concluidos"]
                                           if day <= str(eligible_end)]) != eligible_count):
                raise ValueError("Ainda existem dias sem conferencia concluida.")
            conn.execute("""UPDATE jobs SET status = 'complete', owner = NULL, lease_until = NULL,
                last_error = NULL, rate_limited_until = NULL, next_attempt = NULL,
                updated_at = ?, completed_at = ? WHERE id = ?""",
                         (now, now, job_id))
            if job["kind"] == "history":
                cursor = str(_date(job["data_fim"]) + dt.timedelta(days=1))
                conn.execute("""UPDATE plans SET history_cursor = ?, history_next_due = ?,
                    last_success = ? WHERE store_id = ?""",
                             (cursor, now + HISTORY_INTERVAL_SECONDS, now, job["store_id"]))
            else:
                plan = conn.execute("SELECT data_inicio, last_success_day FROM plans WHERE store_id = ?",
                                    (job["store_id"],)).fetchone()
                previous = plan["last_success_day"] if plan else None
                frontier = _date(previous) + dt.timedelta(days=1) if previous else _date(plan["data_inicio"])
                # A later manual interval cannot turn an unvisited gap into coverage.
                watermark = max(previous or "", str(eligible_end)) if _date(job["data_inicio"]) <= frontier else previous
                # A job that finishes after its final day leaves today's collection due.
                next_due = now if eligible_end < today else now + INTERVAL_SECONDS
                conn.execute("""UPDATE plans SET next_due = ?, last_success = ?,
                    last_success_day = ? WHERE store_id = ?""",
                             (next_due, now, watermark, job["store_id"]))
            return self._job(conn, job_id)

    def fail_job(self, job_id, owner, message, retryable=True, retry_after=None, now=None, *,
                 reconnect_required=False, rate_limited=False):
        """message must be a sanitized operational label; retry_after is seconds."""
        with self._transaction() as conn:
            now = _time(now)
            job = self._require_owner(conn, job_id, owner, now)
            delay = min(INTERVAL_SECONDS, 15 * 2 ** min(6, job["consecutive_failures"]))
            if retry_after is not None:
                delay = max(1, float(retry_after))
            retryable = retryable and not reconnect_required
            conn.execute("DELETE FROM connection_alert_ack WHERE job_id = ?", (job_id,))
            conn.execute("""UPDATE jobs SET status = ?, last_error = ?, next_attempt = ?, reconnect_check_at = ?,
                rate_limited_until = ?, owner = NULL, lease_until = NULL,
                consecutive_failures = consecutive_failures + 1, updated_at = ? WHERE id = ?""",
                         ("retry" if retryable else "blocked", str(message)[:240],
                          now + delay if retryable else None, now + INTERVAL_SECONDS if reconnect_required else None,
                          now + delay if rate_limited else None, now, job_id))
            return self._job(conn, job_id)

    @staticmethod
    def _error_signature(job):
        # Heartbeats update updated_at. Only the error and attempt identify the
        # warning; fail_job explicitly invalidates acknowledgements even when a
        # later failure repeats the exact same message in this attempt.
        values = [job["id"], job["attempts"], job["last_error"]]
        return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()

    def connection_alerts(self, store_id):
        with self._connection() as conn:
            rows = conn.execute("""SELECT j.*, a.error_signature AS acknowledged_error
                FROM jobs j LEFT JOIN connection_alert_ack a ON a.job_id = j.id
                WHERE j.store_id = ? AND j.status != 'complete' AND j.last_error IS NOT NULL
                    AND j.rate_limited_until IS NULL""",
                                (store_id,)).fetchall()
            return [{"id": row["id"], "signature": self._error_signature(row)}
                    for row in rows if row["acknowledged_error"] != self._error_signature(row)]

    def _connection_alert_rows(self, conn):
        rows = conn.execute("""SELECT j.*, a.error_signature AS acknowledged_error
            FROM jobs j LEFT JOIN connection_alert_ack a ON a.job_id = j.id
            WHERE j.status != 'complete' AND j.last_error IS NOT NULL AND j.rate_limited_until IS NULL
            ORDER BY j.store_id, j.created_at, j.rowid""").fetchall()
        return [row for row in rows if row["acknowledged_error"] != self._error_signature(row)]

    def _has_connection_alerts(self, conn):
        return bool(self._connection_alert_rows(conn))

    @staticmethod
    def _connection_check_pending(conn):
        row = conn.execute("""SELECT requested_generation, completed_generation
            FROM connection_check_state WHERE singleton = 1""").fetchone()
        return bool(row and row["requested_generation"] > row["completed_generation"])

    def _request_connection_check(self, conn, requires_session=False):
        pending = self._connection_check_pending(conn)
        if pending or self._has_connection_alerts(conn):
            conn.execute("""UPDATE connection_check_state
                SET requested_generation = requested_generation + 1,
                    requires_session = CASE WHEN ? OR (requested_generation > completed_generation
                        AND requires_session = 1) THEN 1 ELSE 0 END
                WHERE singleton = 1""", (int(bool(requires_session)),))

    @staticmethod
    def _stores_due_for_reconnect_check(conn, now):
        stores = {row[0] for row in conn.execute("""SELECT DISTINCT store_id FROM jobs
            WHERE status = 'blocked' AND reconnect_check_at <= ?""", (now,))}
        if stores:
            stores.difference_update(SyncQueue._rate_limit_deadlines(conn, now))
        return stores

    def connection_check_pending(self, now=None):
        with self._connection() as conn:
            return self._connection_check_pending(conn) or bool(self._stores_due_for_reconnect_check(conn, _time(now)))

    @staticmethod
    def _owns_connection_check(conn, owner, generation, now):
        return conn.execute("""SELECT 1 FROM connection_check_state WHERE singleton = 1
            AND owner = ? AND claimed_generation = ? AND lease_until > ?
            AND completed_generation < claimed_generation""",
                            (owner, generation, now)).fetchone() is not None

    def claim_connection_check(self, owner, now=None, lease_seconds=120):
        if not str(owner or "").strip() or lease_seconds <= 0:
            raise ValueError("Executor e duracao de concessao validos sao obrigatorios.")
        with self._transaction() as conn:
            now = _time(now)
            due_stores = self._stores_due_for_reconnect_check(conn, now)
            reconnect_only = not self._connection_check_pending(conn)
            if reconnect_only:
                if not due_stores:
                    return None
                conn.execute("""UPDATE connection_check_state SET requested_generation = requested_generation + 1
                    WHERE singleton = 1""")
            state = conn.execute("SELECT * FROM connection_check_state WHERE singleton = 1").fetchone()
            if state["owner"] is not None and (state["lease_until"] or 0) > now:
                return None
            generation = max(state["requested_generation"], state["claimed_generation"] + 1)
            # Fence an expired attempt even if a caller reuses the same owner.
            conn.execute("""UPDATE connection_check_state SET requested_generation = ?,
                claimed_generation = ?, owner = ?, lease_until = ? WHERE singleton = 1""",
                         (generation, generation, str(owner), now + lease_seconds))
            stores = {}
            limited = self._rate_limit_deadlines(conn, now)
            for row in self._connection_alert_rows(conn):
                if row["store_id"] in limited:
                    continue
                waiting_for_reconnect = row["status"] == "blocked" and row["reconnect_check_at"] is not None
                if reconnect_only and not waiting_for_reconnect:
                    continue
                if waiting_for_reconnect:
                    if row["store_id"] not in due_stores:
                        continue
                    conn.execute("UPDATE jobs SET reconnect_check_at = ? WHERE id = ?",
                                 (now + INTERVAL_SECONDS, row["id"]))
                store = stores.setdefault(row["store_id"], {
                    "store_id": row["store_id"], "loja": row["loja"],
                    "data_inicio": row["data_inicio"], "data_fim": row["data_fim"],
                    "requires_session": False, "alerts": [],
                })
                store["data_inicio"] = min(store["data_inicio"], row["data_inicio"])
                store["data_fim"] = max(store["data_fim"], row["data_fim"])
                store["requires_session"] |= bool(row["requires_session"])
                store["alerts"].append({"id": row["id"], "signature": self._error_signature(row)})
            return {"generation": generation, "requires_session": bool(state["requires_session"]),
                    "stores": list(stores.values())}

    def owns_connection_check(self, owner, generation, now=None):
        with self._connection() as conn:
            row = conn.execute("SELECT * FROM connection_check_state WHERE singleton = 1").fetchone()
            return bool(row and row["owner"] == owner and row["claimed_generation"] == generation
                        and row["completed_generation"] < generation
                        and (row["lease_until"] or 0) > _time(now))

    def heartbeat_connection_check(self, owner, generation, now=None, lease_seconds=120):
        if lease_seconds <= 0:
            raise ValueError("Duracao de concessao invalida.")
        with self._transaction() as conn:
            now = _time(now)
            if not self._owns_connection_check(conn, owner, generation, now):
                return False
            conn.execute("UPDATE connection_check_state SET lease_until = ? WHERE singleton = 1",
                         (now + lease_seconds,))
            return True

    @staticmethod
    def _acknowledge_connection(conn, row, signature, now):
        conn.execute("""INSERT INTO connection_alert_ack VALUES (?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET error_signature = excluded.error_signature,
                verified_at = excluded.verified_at""", (row["id"], signature, now))
        if row["status"] == "blocked" and row["reconnect_check_at"] is not None:
            conn.execute("""UPDATE jobs SET status = 'queued', next_attempt = ?, updated_at = ?,
                reconnect_check_at = NULL WHERE id = ?""", (now, now, row["id"]))

    def acknowledge_checked_connection(self, owner, generation, store_id, alerts, now=None):
        """Recognize observed errors under the batch lease, including paused jobs."""
        count = 0
        with self._transaction() as conn:
            now = _time(now)
            if not self._owns_connection_check(conn, owner, generation, now):
                return 0
            for alert in alerts:
                row = conn.execute("""SELECT * FROM jobs WHERE id = ? AND store_id = ?
                    AND status != 'complete' AND last_error IS NOT NULL""",
                                   (alert["id"], store_id)).fetchone()
                if row is None or self._error_signature(row) != alert["signature"]:
                    continue
                self._acknowledge_connection(conn, row, alert["signature"], now)
                count += 1
        return count

    def complete_connection_check(self, owner, generation, now=None):
        with self._transaction() as conn:
            now = _time(now)
            if not self._owns_connection_check(conn, owner, generation, now):
                return False
            conn.execute("""UPDATE connection_check_state SET completed_generation = ?,
                requires_session = CASE WHEN requested_generation = ? THEN 0 ELSE requires_session END,
                owner = NULL, lease_until = NULL WHERE singleton = 1""", (generation, generation))
            return True

    def abandon_connection_check(self, owner, generation, now=None):
        """Release only this live grant; its requested generation stays pending."""
        with self._transaction() as conn:
            now = _time(now)
            if not self._owns_connection_check(conn, owner, generation, now):
                return False
            conn.execute("""UPDATE connection_check_state SET owner = NULL, lease_until = NULL
                WHERE singleton = 1""")
            return True

    def acknowledge_connection_alerts(self, job_id, owner, store_id, alerts, *, expected_attempts, now=None):
        """Dismiss only observed warnings after a real provider check, keeping history.

        Only periods waiting for provider reauthorization are requeued. A lost
        lease or an error from a newer attempt cannot be acknowledged.
        """
        count = 0
        with self._transaction() as conn:
            # BEGIN IMMEDIATE may wait. Evaluate the clock after the lock, not
            # before it, so an expired lease cannot acknowledge an old reply.
            now = _time(now)
            if not self._owns(conn, job_id, owner, now):
                return 0
            running = self._job(conn, job_id, detailed=False)
            if running["store_id"] != store_id or running["attempts"] != expected_attempts:
                return 0
            for alert in alerts:
                row = conn.execute("""SELECT * FROM jobs WHERE id = ? AND store_id = ?
                    AND status != 'complete' AND last_error IS NOT NULL""",
                                   (alert["id"], store_id)).fetchone()
                if row is None or self._error_signature(row) != alert["signature"]:
                    continue
                self._acknowledge_connection(conn, row, alert["signature"], now)
                count += 1
        return count

    def pause_automatic(self, store_id, now=None):
        """Disable one store's plan without creating work or losing checkpoints."""
        store_id = str(store_id or "").strip()
        if not store_id:
            raise ValueError("Identificador estavel da loja e obrigatorio.")
        with self._transaction() as conn:
            conn.execute("UPDATE plans SET enabled = 0 WHERE store_id = ?", (store_id,))
            conn.execute("""UPDATE jobs SET status = 'paused', owner = NULL, lease_until = NULL,
                updated_at = ? WHERE store_id = ? AND automatico = 1 AND status != 'complete'""",
                         (_time(now), store_id))

    def pause_all(self, now=None):
        with self._transaction() as conn:
            conn.execute("""UPDATE jobs SET status = 'paused', owner = NULL, lease_until = NULL,
                updated_at = ? WHERE status != 'complete'""", (_time(now),))
            conn.execute("UPDATE plans SET enabled = 0")
            conn.execute("""UPDATE connection_check_state
                SET completed_generation = requested_generation, requires_session = 0,
                    owner = NULL, lease_until = NULL
                WHERE singleton = 1""")

    def reset_history(self, *, now=None):
        """Stop current leases and forget removed data, retaining automatic plans."""
        with self._transaction() as conn:
            now = _time(now)
            conn.execute("""UPDATE jobs SET status = 'paused', owner = NULL, lease_until = NULL,
                updated_at = ? WHERE status != 'complete'""", (now,))
            conn.execute("DELETE FROM days")
            conn.execute("UPDATE sync_revision SET value = value + 1 WHERE singleton = 1")
            conn.execute("DELETE FROM connection_alert_ack")
            conn.execute("""UPDATE plans SET last_success = NULL, last_success_day = NULL,
                next_due = ?, history_cursor = data_inicio, history_next_due = ?""", (now, now))
            conn.execute("""UPDATE connection_check_state
                SET completed_generation = requested_generation, requires_session = 0,
                    owner = NULL, lease_until = NULL WHERE singleton = 1""")

    def store_names_with_completed_days(self, store_id):
        """Return historical names associated with acknowledged days for this store."""
        with self._connection() as conn:
            rows = conn.execute("""SELECT DISTINCT j.loja FROM jobs j
                WHERE j.store_id = ? AND EXISTS (SELECT 1 FROM days d WHERE d.job_id = j.id)""",
                                (store_id,))
            return {row[0] for row in rows}

    def list_jobs(self):
        with self._connection() as conn:
            return [self._job(conn, row[0]) for row in
                    conn.execute("SELECT id FROM jobs ORDER BY created_at DESC, rowid DESC").fetchall()]

    def get_job(self, job_id):
        with self._connection() as conn:
            if not conn.execute("SELECT 1 FROM jobs WHERE id = ?", (job_id,)).fetchone():
                return None
            return self._job(conn, job_id)

    def schedule_due(self, today, now=None):
        """Schedule uncovered dates through today for each enabled plan.

        The end of the original request belongs to that job. Automatic cycles
        follow the calendar and reuse confirmed closed days.
        """
        today, now = _date(today), _time(now)
        today_iso = str(today)
        midnight = dt.datetime.combine(today, dt.time.min, SYNC_TIMEZONE).timestamp()
        first_due_from_today = midnight + INTERVAL_SECONDS
        scheduled = []
        with self._transaction() as conn:
            plans = conn.execute("SELECT * FROM plans WHERE enabled = 1 ORDER BY store_id").fetchall()
            confirmed_today = self._current_day_confirmations(conn, today, midnight, now) if plans else {}
            limited = self._rate_limit_deadlines(conn, now)
            for plan in plans:
                if plan["store_id"] in limited:
                    continue
                start = _date(plan["data_inicio"])
                if start > today:
                    continue
                # A cooldown set before midnight must not delay the new day's first collection.
                next_due = plan["next_due"]
                if next_due > now and next_due >= first_due_from_today:
                    continue
                pending = conn.execute("""
                    SELECT j.id, j.data_inicio, j.data_fim, j.attempts, j.last_error, j.rate_limited_until,
                           a.error_signature, d.day AS collected_today
                    FROM jobs j LEFT JOIN connection_alert_ack a ON a.job_id = j.id
                    LEFT JOIN days d ON d.job_id = j.id AND d.day = ?
                        AND d.collection_started_at >= ? AND d.collection_started_at <= d.completed_at
                        AND d.completed_at <= ?
                    WHERE j.store_id = ? AND j.status NOT IN ('complete', 'paused')
                """, (today_iso, midnight, now, plan["store_id"])).fetchall()
                if pending:
                    # An acknowledged current day in a longer job will never
                    # run again in that job. Refresh it in a separate daily turn
                    # after the normal interval, preserving the historical work.
                    last_today = confirmed_today.get(plan["store_id"])
                    if last_today is not None and now < last_today + INTERVAL_SECONDS:
                        continue
                    if any(
                        (row["data_inicio"] <= today_iso <= row["data_fim"] and
                         (not row["collected_today"] or row["data_inicio"] == row["data_fim"])) or (
                            row["last_error"] and row["rate_limited_until"] is None
                            and row["error_signature"] != self._error_signature(row)
                        )
                        for row in pending
                    ):
                        continue
                    # Older jobs own their dates, but not the days between their
                    # end and today. Recover that gap even while history runs.
                    for row in pending:
                        if row["data_inicio"] <= today_iso:
                            end = _date(row["data_fim"])
                            start = max(start, today if end >= today else end + dt.timedelta(days=1))
                begin = start
                if begin < today:
                    covered = self._confirmed_days(conn, plan["store_id"], str(begin), today_iso, now)
                    while begin < today and str(begin) in covered:
                        begin += dt.timedelta(days=1)
                scheduled.append(self._enqueue(conn, plan["store_id"], plan["loja"],
                    str(begin), today_iso, False, True, "recent", now, plan["requires_session"]))
            if scheduled:
                self._request_connection_check(conn, requires_session=any(
                    job["requires_session"] for job in scheduled))
            return scheduled

    def summary(self, now=None):
        with self._connection() as conn:
            conn.execute("BEGIN")
            rows = conn.execute("""SELECT id FROM jobs WHERE status != 'complete'
                OR batch_number = (SELECT batch_number FROM sync_revision WHERE singleton = 1)
                OR id IN (SELECT id FROM jobs WHERE status = 'complete' ORDER BY created_at DESC, rowid DESC LIMIT 20)
                OR id IN (SELECT j.id FROM jobs j WHERE j.id = (
                    SELECT latest.id FROM jobs latest WHERE latest.store_id = j.store_id
                    ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1))
                ORDER BY created_at DESC, rowid DESC""").fetchall()
            jobs = [self._job(conn, row[0], detailed=False) for row in rows]
            current = _time(now)
            today = dt.datetime.fromtimestamp(current, SYNC_TIMEZONE).date()
            midnight = dt.datetime.combine(today, dt.time.min, SYNC_TIMEZONE).timestamp()
            confirmed_today = self._current_day_confirmations(conn, today, midnight, current)
            batch_number = conn.execute("SELECT batch_number FROM sync_revision WHERE singleton = 1").fetchone()[0]
            acknowledgements = {row["job_id"]: row["error_signature"] for row in
                                conn.execute("SELECT job_id, error_signature FROM connection_alert_ack")}
            limited = self._rate_limit_deadlines(conn, current)
            for job in jobs:
                deadline = limited.get(job["store_id"])
                if deadline is not None and job["status"] in {"queued", "retry"}:
                    # Report when the dispatcher can actually start this job.
                    # Preserve its durable status so it resumes normally at expiry.
                    job["status"] = "retry"
                    job["next_attempt"] = max(job["next_attempt"] or 0, deadline)
                job["aviso_conexao_verificado"] = bool(job["last_error"] and
                    acknowledgements.get(job["id"]) == self._error_signature(job))
                job["proximo_dia"] = self._next_pending_day(conn, job, current) if job["status"] != "complete" else None
                for private in ("owner", "signature", "requires_session", "account_id", "waiting_since", "consecutive_failures"):
                    job.pop(private, None)
            plans = conn.execute("SELECT * FROM plans ORDER BY loja, store_id").fetchall()
            stores = []
            for plan in plans:
                related = [job for job in jobs if job["store_id"] == plan["store_id"]]
                pending = [job for job in related if job["status"] != "complete"]
                operational = [job for job in pending if job["status"] != "paused"]
                job = next((job for job in pending if job["status"] == "running"), None)
                latest = related[0] if related else None
                selected = (latest if latest and latest["status"] == "complete" else pending[-1] if pending else latest)
                job = job or (operational[-1] if operational else selected)
                due = plan["next_due"] if plan["enabled"] else None
                if job and job["status"] != "complete":
                    due = job["next_attempt"] if job["status"] in {"queued", "retry"} else None
                # Count each requested store/day once, preferring the newest
                # cycle when overlapping requests have different force flags.
                coverage = {}
                represented = [value for value in related if value["batch_number"] == batch_number
                               and (value["status"] != "paused" or value is latest)]
                for value in represented:
                    day = _date(value["data_inicio"])
                    end = min(_date(value["data_fim"]), today)
                    confirmed = set(value["dias_concluidos"])
                    while day <= end:
                        coverage.setdefault(str(day), str(day) in confirmed)
                        day += dt.timedelta(days=1)
                next_days = [value["proximo_dia"] for value in operational if value.get("proximo_dia")]
                stores.append({"loja": plan["loja"], "store_id": plan["store_id"],
                    "habilitado": bool(plan["enabled"]), "status": job["status"] if job else "idle",
                    "data_inicio": job["data_inicio"] if job else plan["data_inicio"],
                    "data_fim": job["data_fim"] if job else plan["data_fim"],
                    "dias_concluidos": sum(coverage.values()),
                    "dias_total": len(coverage),
                    "proximo_dia": max(next_days) if next_days else None,
                    "dia_atual": job.get("proximo_dia") if job and job["status"] == "running" else None,
                    "aguardando": bool(operational) and not any(value["status"] == "running" for value in operational),
                    "pendentes": len(operational), "pausados": len(pending) - len(operational),
                    "checkpoint": job["checkpoint"] if job else {},
                    "proxima_execucao": _iso(due),
                    "ultimo_erro": job["last_error"] if job and not job["aviso_conexao_verificado"] else None,
                    "aviso_conexao_verificado": bool(job and job["aviso_conexao_verificado"]),
                    "ultima_conferencia": _iso(plan["last_success"]),
                    "conferencia_hoje_em": _iso(confirmed_today.get(plan["store_id"])),
                    "job_id": job["id"] if job else None,
                    "forcar_resync": job["forcar_resync"] if job else bool(plan["forcar_resync"])})
            return {"lojas": stores, "jobs": jobs, "data_referencia": str(today),
                    "data_revision": conn.execute("SELECT value FROM sync_revision WHERE singleton = 1").fetchone()[0],
                    "dias_confirmados": sum(store["dias_concluidos"] for store in stores),
                    "dias_total": sum(store["dias_total"] for store in stores),
                    "aguardando": sum(store["aguardando"] for store in stores),
                    "verificando_conexoes": self._connection_check_pending(conn),
                    "pendentes": sum(job["status"] not in {"complete", "paused"} for job in jobs),
                    "pausados": sum(job["status"] == "paused" for job in jobs),
                    "habilitadas": sum(bool(plan["enabled"]) for plan in plans)}
