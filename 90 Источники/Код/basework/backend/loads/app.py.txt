"""Закрытый шлюз BaseWork для адресного сбора отправлений Ozon."""
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import ssl
import time
from contextlib import closing, contextmanager
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

APP = "loads"
DAG = "ozon_postings_dag"
COOKIE = "__Host-basework-loads"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
FILES = {
    "/embed/": ("embed.html", "text/html; charset=utf-8"),
    "/bridge/main.js": ("main.js", "text/javascript; charset=utf-8"),
    "/bridge/main.css": ("main.css", "text/css; charset=utf-8"),
}
CLAIMS = ("sid", "sub", "assignment_revision", "session_generation")
MOSCOW = timezone(timedelta(hours=3))
SCHEMA = """
CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, verifier TEXT NOT NULL, channel TEXT NOT NULL, expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, claims TEXT NOT NULL, csrf TEXT NOT NULL, expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS runs(
    id TEXT PRIMARY KEY, cabinet TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL,
    state TEXT NOT NULL, created REAL NOT NULL
);
"""


class Problem(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def unique_json(raw):
    def pairs(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError()
        return result
    return json.loads(raw, object_pairs_hook=pairs)


def respond_json(value, status=200, headers=()):
    return status, json.dumps(value, ensure_ascii=False).encode(), [
        ("Content-Type", "application/json; charset=utf-8"), *headers,
    ]


def body(env, keys):
    size = int(env.get("CONTENT_LENGTH") or "0")
    if env.get("CONTENT_TYPE") != "application/json" or not 0 < size <= 4096:
        raise Problem(400, "invalid_request")
    try:
        value = unique_json(env["wsgi.input"].read(size))
    except ValueError:
        raise Problem(400, "invalid_request") from None
    if type(value) is not dict or set(value) != set(keys):
        raise Problem(400, "invalid_request")
    return value


class Bridge:
    def __init__(self, config, database):
        self.config, self.database = config, database
        self.center_http = build_opener(ProxyHandler({}), NoRedirect(),
                                       HTTPSHandler(context=ssl.create_default_context(cafile=config["center_ca"])))
        self.internal_http = build_opener(ProxyHandler({}), NoRedirect())
        self.runner_token = None
        with self.connect() as db:
            if str(self.database) != ":memory:":
                db.execute("PRAGMA journal_mode = WAL")
            db.executescript(SCHEMA)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.database, timeout=4)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def http(self, opener, url, *, payload=None, headers=None, limit=32768):
        data = None if payload is None else json.dumps(payload).encode()
        fields = dict(headers or {})
        if data is not None:
            fields["Content-Type"] = "application/json"
        try:
            try:
                reply = opener.open(Request(url, data=data, headers=fields), timeout=8)
            except HTTPError as error:
                reply = error
            with reply:
                raw = reply.read(limit + 1)
                if len(raw) > limit:
                    raise Problem(503, "upstream_limit")
                return reply.status, raw, reply.headers
        except (URLError, TimeoutError, OSError):
            raise Problem(503, "upstream_unavailable") from None

    def center(self, route, payload):
        config = self.config
        status, raw, _ = self.http(
            self.center_http, config["center"] + "/api/v1/central/internal/" + route,
            payload={**payload, "aud": APP, "iss": config["issuer"], "contract": 1},
            headers={"X-Application": APP, "X-Credential": config["credential"],
                     "Authorization": "Bearer " + config["service_key"]},
        )
        if status in (400, 401, 403, 409):
            raise Problem(403, "access_denied")
        if status != 200:
            raise Problem(503, "center_unavailable")
        result = json.loads(raw)
        if result.get("v") != 1 or result.get("iss") != config["issuer"] or result.get("aud") != APP:
            raise Problem(503, "center_unavailable")
        return result

    def authorize(self, claims, action):
        result = self.center("authorize", {**claims, "action": action, "resource_type": "", "resource_id": ""})
        if result.get("allowed") is not True or result.get("subject_uuid") != claims["sub"]:
            raise Problem(403, "access_denied")

    def prepare(self, channel):
        if not isinstance(channel, str) or not re.fullmatch(r"[a-f0-9]{32}", channel):
            raise Problem(400, "invalid_request")
        attempt, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with self.connect() as db:
            db.execute("DELETE FROM attempts WHERE expires<=?", (time.time(),))
            db.execute("INSERT INTO attempts VALUES(?,?,?,?)", (attempt, verifier, channel, time.time() + 30))
        return respond_json({"attempt": attempt, "challenge": digest(verifier)})

    def exchange(self, values):
        if any(not isinstance(values[key], str) or not TOKEN.fullmatch(values[key]) for key in ("attempt", "code")):
            raise Problem(400, "invalid_request")
        with self.connect() as db:
            row = db.execute("DELETE FROM attempts WHERE id=? AND channel=? AND expires>? RETURNING verifier",
                             (values["attempt"], values["channel"], time.time())).fetchone()
        if row is None:
            raise Problem(403, "access_denied")
        result = self.center("redeem", {**values, "verifier": row["verifier"], "origin": self.config["origin"]})
        expiry = datetime.fromisoformat(result["expires_at"]).timestamp()
        if not time.time() < expiry <= time.time() + 121:
            raise Problem(503, "center_unavailable")
        claims = {key: result[key] for key in CLAIMS}
        self.authorize(claims, "read")
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with self.connect() as db:
            db.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
            db.execute("INSERT INTO sessions VALUES(?,?,?,?)", (digest(token), json.dumps(claims), csrf, expiry))
        cookie = f"{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=120"
        return respond_json({"token": token, "csrf": csrf, "expires": expiry}, headers=(("Set-Cookie", cookie),))

    def session(self, env, action="read"):
        auth = env.get("HTTP_AUTHORIZATION", "")
        token_value = auth[7:].strip() if auth.startswith("Bearer ") else ""
        if not token_value:
            cookie = SimpleCookie()
            cookie.load(env.get("HTTP_COOKIE", ""))
            value = cookie.get(COOKIE)
            token_value = value.value if value is not None else ""
        if not TOKEN.fullmatch(token_value):
            raise Problem(401, "session_required")
        with self.connect() as db:
            row = db.execute("SELECT claims,csrf FROM sessions WHERE id=? AND expires>?",
                             (digest(token_value), time.time())).fetchone()
        if row is None:
            raise Problem(401, "session_required")
        claims = json.loads(row["claims"])
        self.authorize(claims, action)
        return row["csrf"]

    def token(self):
        cached = self.runner_token
        if cached and cached[0] > time.monotonic():
            return cached[1]
        status, raw, _ = self.http(self.internal_http, self.config["airflow"] + "/auth/token",
                                   payload=self.config["runner"])
        if status not in (200, 201):
            raise Problem(503, "airflow_unavailable")
        token = json.loads(raw).get("access_token")
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{30,8192}", token):
            raise Problem(503, "airflow_unavailable")
        self.runner_token = (time.monotonic() + 120, token)
        return token

    def airflow(self, path, *, payload=None):
        code, raw, headers = self.http(
            self.internal_http, self.config["airflow"] + path,
            headers={"Authorization": "Bearer " + self.token()}, payload=payload,
        )
        if code == 401:
            self.runner_token = None
            code, raw, headers = self.http(
                self.internal_http, self.config["airflow"] + path,
                headers={"Authorization": "Bearer " + self.token()}, payload=payload,
            )
        return code, raw, headers

    def scope(self, values):
        if set(values) != {"cabinet", "date_from", "date_to"}:
            raise Problem(400, "invalid_period")
        cabinet, start, end = (values[key] for key in ("cabinet", "date_from", "date_to"))
        if not isinstance(cabinet, str) or cabinet not in self.config["cabinets"]:
            raise Problem(403, "cabinet_denied")
        if not all(isinstance(day, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) for day in (start, end)):
            raise Problem(400, "invalid_period")
        try:
            begin, finish = date.fromisoformat(start), date.fromisoformat(end)
        except ValueError:
            raise Problem(400, "invalid_period") from None
        if begin > finish or (finish - begin).days >= 62 or finish >= datetime.now(MOSCOW).date():
            raise Problem(400, "invalid_period")
        return cabinet, start, end

    def coverage(self, scope):
        cabinet, start, end = scope
        client_id = self.config["cabinets"][cabinet]["client_id"]
        query = urlencode({"date_from": start, "date_to": end, "client_id": client_id, "include_meta": "true"})
        code, raw, _ = self.http(
            self.internal_http, self.config["source"] + "/ozon_postings?" + query,
            headers={"Authorization": "Bearer " + self.config["source_key"]}, limit=16 * 1024 * 1024,
        )
        value = json.loads(raw)
        if code == 404 and value.get("detail", "").startswith("Период загружен не полностью"):
            return {"coverage": "missing"}
        meta = value.get("meta", {})
        if (code != 200 or meta.get("coverage") != "complete" or meta.get("clients") != [client_id]
                or meta.get("date_from") != start or meta.get("date_to") != end or not isinstance(value.get("rows"), list)):
            raise Problem(503, "source_unavailable")
        return {"coverage": "empty" if not value["rows"] else "complete",
                "updated_at": meta.get("source_updated_at")}

    def observed_run(self, run):
        path = f"/api/v2/dags/{DAG}/dagRuns/{run['id']}"
        code, raw, _ = self.airflow(path)
        if code == 404:
            if run["state"] == "failed":
                return "failed"
            # Если запуск не подтвердился в Airflow за 5 минут, разблокируем период для повтора.
            created = float(run["created"]) if "created" in run.keys() and run["created"] is not None else time.time()
            return "failed" if time.time() - created >= 300 else "unknown"
        if code != 200:
            raise Problem(503, "airflow_unavailable")
        value = json.loads(raw)
        if value.get("dag_run_id") != run["id"] or value.get("dag_id") != DAG:
            raise Problem(503, "airflow_unavailable")
        return value.get("state") if value.get("state") in {"queued", "running", "success", "failed"} else "unknown"

    def report_run(self, run):
        observed = self.observed_run(run)
        with self.connect() as db:
            db.execute("UPDATE runs SET state=? WHERE id=?", (observed, run["id"]))
        value = {"run_id": run["id"], "state": observed}
        if observed == "success":
            value.update(self.coverage((run["cabinet"], run["start"], run["end"])))
        return value

    def repair(self, scope):
        cabinet, start, end = scope
        status = self.coverage(scope)
        if status["coverage"] != "missing":
            return {**status, "state": "already_loaded"}
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute("SELECT * FROM runs WHERE cabinet=? AND start<=? AND end>=? "
                             "AND state NOT IN ('success','failed') ORDER BY created DESC LIMIT 1",
                             (cabinet, end, start)).fetchone()
            if old is None:
                run_id = "basework__" + secrets.token_hex(16)
                db.execute("INSERT INTO runs VALUES(?,?,?,?,?,?)",
                           (run_id, cabinet, start, end, "unknown", time.time()))
        if old is not None:
            if (old["start"], old["end"]) != (start, end):
                raise Problem(409, "overlapping_run")
            return self.report_run(old)
        run = {"id": run_id, "cabinet": cabinet, "start": start, "end": end, "state": "unknown"}
        payload = {"dag_run_id": run_id, "logical_date": datetime.now(timezone.utc).isoformat(),
                   "conf": {"client_id": self.config["cabinets"][cabinet]["client_id"],
                            "date_from": start, "date_to": end}}
        try:
            code, raw, _ = self.airflow(f"/api/v2/dags/{DAG}/dagRuns", payload=payload)
            if code in (200, 201) and json.loads(raw).get("dag_run_id") == run_id:
                with self.connect() as db:
                    db.execute("UPDATE runs SET state='queued' WHERE id=?", (run_id,))
                return {"run_id": run_id, "state": "queued"}
            if code in (400, 401, 403, 422):
                with self.connect() as db:
                    db.execute("UPDATE runs SET state='failed' WHERE id=?", (run_id,))
                raise Problem(503, "repair_rejected")
        except Problem as error:
            if error.code == "repair_rejected":
                raise
        try:
            return self.report_run(run)
        except Problem:
            return {"run_id": run_id, "state": "unknown"}

    def dispatch(self, env):
        path, method, query = env["PATH_INFO"], env["REQUEST_METHOD"], env.get("QUERY_STRING", "")
        if env.get("HTTP_HOST") != urlsplit(self.config["origin"]).netloc or env.get("HTTP_X_FORWARDED_PROTO") != "https":
            raise Problem(403, "access_denied")
        if method == "GET" and path in FILES and not query:
            file, mime = FILES[path]
            raw = (Path(__file__).parent / file).read_bytes()
            if path == "/embed/":
                raw = raw.replace(b"__BASEWORK_ISSUER__", self.config["issuer"].encode())
            return 200, raw, [("Content-Type", mime)]
        if method == "GET" and path == "/bridge/health" and not query:
            return respond_json({"status": "ready"})
        if method == "POST" and env.get("HTTP_ORIGIN") == self.config["origin"] and not query:
            if path == "/bridge/prepare":
                return self.prepare(body(env, ("channel",))["channel"])
            if path == "/bridge/exchange":
                return self.exchange(body(env, ("attempt", "code", "channel")))
            if path == "/bridge/repair":
                csrf = self.session(env, "repair")
                if not hmac.compare_digest(csrf, env.get("HTTP_X_CSRF_TOKEN", "")):
                    raise Problem(403, "access_denied")
                return respond_json(self.repair(self.scope(body(env, ("cabinet", "date_from", "date_to")))))
        if method != "GET":
            raise Problem(405, "invalid_method")
        self.session(env)
        if path == "/bridge/access" and not query:
            return respond_json({"allowed": True})
        if path == "/bridge/cabinets" and not query:
            return respond_json({"cabinets": {key: value["label"] for key, value in self.config["cabinets"].items()}})
        if path in ("/bridge/coverage", "/bridge/job"):
            try:
                fields = parse_qs(query, strict_parsing=True, max_num_fields=3)
            except ValueError:
                raise Problem(400, "invalid_request") from None
            if any(len(v) != 1 for v in fields.values()):
                raise Problem(400, "invalid_request")
            cabinet, start, end = self.scope({key: values[0] for key, values in fields.items()})
            if path == "/bridge/coverage":
                return respond_json(self.coverage((cabinet, start, end)))
            with self.connect() as db:
                row = db.execute("SELECT * FROM runs WHERE cabinet=? AND start=? AND end=? ORDER BY created DESC LIMIT 1",
                                 (cabinet, start, end)).fetchone()
            return respond_json(self.report_run(row) if row else {"state": "none"})
        raise Problem(404, "not_found")

    def __call__(self, env, start_response):
        try:
            code, raw, headers = self.dispatch(env)
        except Problem as error:
            code, raw, headers = respond_json({"error": error.code}, error.status)
        except (ValueError, TypeError, KeyError, AttributeError, OSError, CookieError, sqlite3.Error):
            code, raw, headers = respond_json({"error": "request_unavailable"}, 503)
        issuer = self.config["issuer"]
        csp = f"frame-ancestors 'self' {issuer};"
        if env.get("PATH_INFO") in FILES:
            csp += " default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'self';"
        headers += [("Cache-Control", "no-store, private"), ("X-Content-Type-Options", "nosniff"),
                    ("Content-Security-Policy", csp),
                    ("Content-Length", str(len(raw)))]
        start_response(f"{code} {HTTPStatus(code).phrase}", headers)
        return [raw]


@lru_cache
def runtime():
    root = Path(os.environ.get("BASEWORK_LOADS_RUNTIME", "/run/basework-loads"))
    config = unique_json((root / "config.json").read_bytes())
    for key in ("issuer", "origin"):
        url = urlsplit(config[key])
        if url.scheme != "https" or not re.fullmatch(r"[a-z0-9.-]+(?::\d+)?", url.netloc) or url.path or url.query or url.fragment:
            raise ValueError("Неверный адрес сервиса загрузок")
    if config["issuer"] == config["origin"] or not config["cabinets"]:
        raise ValueError("Сервис загрузок требует отдельный адрес и список кабинетов")
    for key, expected in (("center", "https://central:8443"), ("airflow", "http://airflow-web:8080"), ("source", "http://data-source-api:8000")):
        if config[key] != expected:
            raise ValueError("Не совпал внутренний адрес сервиса загрузок")
    return Bridge(config, root / "data" / "bridge.sqlite")


def application(environ, start_response):
    try:
        return runtime()(environ, start_response)
    except (OSError, ValueError, KeyError, sqlite3.Error):
        raw = b'{"error":"configuration_unavailable"}'
        start_response("503 Service Unavailable", [("Content-Type", "application/json"), ("Cache-Control", "no-store")])
        return [raw]
