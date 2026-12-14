"""Read-only database access for the audit report generator.

Two backends behind the same two functions, `ch` and `pg`:

  - tunnel (default on a laptop): production through the read-only SSH tunnel.
    Credentials come from ee/melonade/.env (TUNNEL_* and pg_*); Postgres runs
    through psql. Never copied or printed.
  - direct (the audits worker inside melonade): ClickHouse over HTTP(S) at
    ch_host:ch_port_http and Postgres through psycopg2, with melonade's own
    settings (python-decouple, same names as utils/ch_client.py and pg_client.py).

Pick one with `configure("direct")` or AUDIT_DB=direct. Both are read-only:
every ClickHouse request carries readonly=1 and every Postgres query runs in a
READ ONLY transaction. The worker's writes to public.audits live in
audits/store.py, never here.
"""
import base64
import glob
import json
import os
import re
import shutil
import ssl
import subprocess
import urllib.error
import urllib.parse
import urllib.request

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
MODES = ("tunnel", "direct")
_MODE = None                 # set by configure(); else AUDIT_DB; else tunnel


class DBError(RuntimeError):
    pass


def configure(mode):
    """Select the backend for this process: tunnel or direct."""
    global _MODE
    if mode not in MODES:
        raise ValueError(f"unknown database mode {mode!r}; use one of {MODES}")
    _MODE = mode


def mode():
    global _MODE
    if _MODE is None:
        _MODE = setting("AUDIT_DB") or "tunnel"
    return _MODE


# ---- settings ------------------------------------------------------------------------------

def env_file():
    d = ENGINE_DIR
    while d != "/":
        for rel in (("ee", "melonade", ".env"), ("ee", "audits", ".env")):
            if os.path.exists(os.path.join(d, *rel)):
                return os.path.join(d, *rel)
        d = os.path.dirname(d)
    raise DBError("no env file found (ee/melonade/.env or ee/audits/.env); set AUDIT_ENV_FILE")


def load_env():
    path = os.environ.get("AUDIT_ENV_FILE") or env_file()
    if not os.path.exists(path):
        raise DBError(f"env file not found: {path}")
    env = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


_ENV = None


def env():
    """The tunnel backend's settings (ee/melonade/.env)."""
    global _ENV
    if _ENV is None:
        _ENV = load_env()
    return _ENV


def setting(name, default=None):
    """A melonade setting for the direct backend: python-decouple when it is installed
    (it reads the .env baked into the image and the task's environment), else os.environ."""
    try:
        from decouple import config
    except ImportError:
        return os.environ.get(name, default)
    return config(name, default=default)


def _first(*names, default=None):
    for n in names:
        v = setting(n)
        if v not in (None, ""):
            return v
    return default


def _flag(name, default):
    v = setting(name)
    if v in (None, ""):
        return default
    return str(v).strip().lower() in ("1", "true", "yes", "on")


def ch_target():
    """(base url, user, password, ssl context or None) for the active backend."""
    if mode() == "tunnel":
        e = env()
        return (f"http://{e.get('TUNNEL_CH_HOST', '127.0.0.1')}:{e.get('TUNNEL_CH_PORT', '8143')}/",
                e["TUNNEL_CH_USER"], e["TUNNEL_CH_PASSWORD"], None)
    host = _first("ch_host", "CLICKHOUSE_HOST")
    port = _first("ch_port_http", "CLICKHOUSE_PORT", default="8123")
    if not host:
        raise DBError("ClickHouse is not configured (ch_host / CLICKHOUSE_HOST)")
    user = _first("ch_user", "CLICKHOUSE_USER", default="default")
    password = _first("ch_password", "CLICKHOUSE_PASSWORD", default="")
    ctx = None
    scheme = "http"
    if _flag("CLICKHOUSE_USE_TLS", False) and _flag("CLICKHOUSE_SECURE", True):
        scheme = "https"
        ctx = ssl.create_default_context(cafile=setting("CLICKHOUSE_TLS_CA_PATH") or None)
        skip = setting("CLICKHOUSE_TLS_SKIP_VERIFY")
        verify = (not _flag("CLICKHOUSE_TLS_SKIP_VERIFY", False)) if skip not in (None, "") else _flag("CLICKHOUSE_VERIFY", True)
        if not verify:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
    return f"{scheme}://{host}:{port}/", user, password, ctx


# ---- ClickHouse ------------------------------------------------------------------------------

class Literal(str):
    """A parameter value already written in ClickHouse's text format (an array literal such as
    "['a','b\\'c']"); sent as is."""


def ch_param(value):
    """ClickHouse reads HTTP query parameters in its escaped text format (as TabSeparated), so a
    backslash in a plain string is an escape character: '\\.' would arrive as '.'. Escape plain
    strings once; numbers and Literal values go as they are."""
    if isinstance(value, Literal) or not isinstance(value, str):
        return str(value)
    return value.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")


def ch(sql, params=None, timeout=120):
    """Run one read-only ClickHouse query and return its rows as dicts.

    `params` are bound server-side ({name:Type} placeholders), so values taken
    from an audit's filters never reach the SQL text.
    """
    base, user, password, ctx = ch_target()
    q = {
        "readonly": "1",
        "max_execution_time": str(timeout - 10),
        "max_query_size": "8000000",
        "output_format_json_quote_64bit_integers": "1",
    }
    for k, v in (params or {}).items():
        q["param_" + k] = ch_param(v)
    url = base + "?" + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, data=(sql.rstrip().rstrip(";") + "\nFORMAT JSON").encode())
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    req.add_header("Authorization", "Basic " + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
            return json.loads(r.read())["data"]
    except urllib.error.HTTPError as err:
        raise DBError("ClickHouse: " + err.read().decode(errors="replace")[:600]) from None
    except urllib.error.URLError as err:
        where = urllib.parse.urlparse(base).netloc
        hint = (" Open the read-only tunnel first (see SKILL.md, 'Before you run')." if mode() == "tunnel" else "")
        raise DBError(f"ClickHouse is not reachable on {where} ({err.reason}).{hint}") from None


# ---- Postgres --------------------------------------------------------------------------------

_SAFE = re.compile(r"^[A-Za-z0-9_.:@ \-]{0,200}$")
# psql's :'name' (a quoted literal); `::type` casts are left alone.
_PSQL_VAR = re.compile(r"(?<!:):'(\w+)'")


def _wrap(sql):
    """The query as one jsonb value, so both backends return the same JSON shapes
    (timestamps as ISO strings, jsonb as objects) as psql's output."""
    return f"SELECT coalesce(json_agg(t), '[]'::json)::jsonb FROM ({sql.rstrip().rstrip(';')}) t"


def psycopg_query(sql):
    """psql variables -> psycopg2 named parameters. `%` is doubled first because
    psycopg2 treats it as a placeholder once parameters are passed."""
    return _PSQL_VAR.sub(lambda m: f"%({m.group(1)})s", sql.replace("%", "%%"))


def _psql():
    p = shutil.which("psql")
    if p:
        return p
    for pat in ("~/.local/share/mise/installs/postgres/*/bin/psql", "/opt/homebrew/opt/libpq/bin/psql",
                "/opt/homebrew/opt/postgresql*/bin/psql"):
        hits = sorted(glob.glob(os.path.expanduser(pat)))
        if hits:
            return hits[-1]
    raise DBError("psql not found; install libpq or add psql to PATH")


def pg(sql, variables=None, timeout=60):
    """Run one SELECT inside a READ ONLY transaction and return rows as dicts.

    `variables` are referenced as :'name' in the SQL.
    """
    for k, v in (variables or {}).items():
        if not _SAFE.match(str(v)):
            raise DBError(f"unsafe value for Postgres variable {k}")
    if mode() == "direct":
        return _pg_direct(sql, variables or {}, timeout)
    return _pg_tunnel(sql, variables or {}, timeout)


def _pg_tunnel(sql, variables, timeout):
    e = env()
    cmd = [_psql(), "-h", e.get("TUNNEL_PG_HOST", "127.0.0.1"), "-p", e.get("TUNNEL_PG_PORT", "5420"),
           "-U", e["pg_user"], "-d", e.get("pg_dbname", "app"), "-At", "-X", "-v", "ON_ERROR_STOP=1"]
    for k, v in variables.items():
        cmd += ["-v", f"{k}={v}"]
    wrapped = f"BEGIN READ ONLY;\n{_wrap(sql)};\nCOMMIT;\n"
    try:
        out = subprocess.run(cmd, input=wrapped, capture_output=True, text=True, timeout=timeout,
                             env={**os.environ, "PGPASSWORD": e["pg_password"], "PGCONNECT_TIMEOUT": "10"})
    except subprocess.TimeoutExpired:
        raise DBError("Postgres query timed out") from None
    if out.returncode != 0:
        raise DBError("Postgres: " + out.stderr.strip()[:600] +
                      " (is the read-only tunnel open? see SKILL.md, 'Before you run')")
    for line in out.stdout.splitlines():
        if line.startswith("["):
            return json.loads(line)
    return []


def pg_connect(application_name="melonade-audits", statement_timeout_s=60):
    """A psycopg2 connection with melonade's Postgres settings (used by the direct
    backend and by audits/store.py).

    Production reaches Postgres through RDS Proxy, which refuses startup options
    ("RDS Proxy currently doesn't support command-line options"), so the statement
    timeout is set with SET once connected instead of `options=-c ...`."""
    try:
        import psycopg2
    except ImportError:
        raise DBError("psycopg2 is not installed") from None
    conn = psycopg2.connect(host=setting("pg_host"), dbname=setting("pg_dbname"), user=setting("pg_user"),
                            password=setting("pg_password"), port=int(setting("pg_port", 5432)),
                            application_name=application_name, connect_timeout=10)
    if statement_timeout_s:
        try:
            with conn.cursor() as cur:
                cur.execute("SET statement_timeout = %s", (int(statement_timeout_s * 1000),))
            conn.commit()
        except Exception:
            conn.close()
            raise
    return conn


def _pg_direct(sql, variables, timeout):
    try:
        conn = pg_connect(statement_timeout_s=timeout)
    except DBError:
        raise
    except Exception as e:  # psycopg2.OperationalError and friends
        raise DBError(f"Postgres: {str(e).strip()[:300]}") from None
    try:
        conn.set_session(readonly=True)
        with conn.cursor() as cur:
            cur.execute(psycopg_query(_wrap(sql)), variables)
            row = cur.fetchone()
        conn.rollback()
        return (row[0] if row else None) or []
    except Exception as e:
        raise DBError(f"Postgres: {str(e).strip()[:600]}") from None
    finally:
        conn.close()
