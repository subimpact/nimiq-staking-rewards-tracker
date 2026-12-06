"""Read-only HTTP API for the Nimiq Staking Rewards Tracker.

Implements the routes from SPEC.md using only the Python standard library
(http.server). Every endpoint is a GET returning JSON. Errors are returned as
JSON bodies of the form {"error": "..."} with an appropriate status code.
"""

import json
import re
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def _query(params, key, default):
    vals = params.get(key)
    if not vals:
        return default
    return vals[-1]


import threading
import time


class JobStatus:
    def __init__(self):
        self._lock = threading.Lock()
        self.last_run_ms = None
        self.jobs = {
            name: {
                "last_ok_ms": None,
                "last_error": None,
                "last_error_ms": None,
            }
            for name in ("snapshot", "ingest", "cycle_close", "verify")
        }

    def record_ok(self, job, now_ms):
        with self._lock:
            if job in self.jobs:
                self.jobs[job]["last_ok_ms"] = now_ms

    def record_error(self, job, error_str, now_ms):
        with self._lock:
            if job in self.jobs:
                self.jobs[job]["last_error"] = str(error_str)
                self.jobs[job]["last_error_ms"] = now_ms

    def record_tick_end(self, now_ms):
        with self._lock:
            self.last_run_ms = now_ms

    def snapshot(self):
        with self._lock:
            return {
                "last_run_ms": self.last_run_ms,
                "jobs": {k: dict(v) for k, v in self.jobs.items()},
            }


class APIServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, addr, db, cfg, status=None):
        self.db = db
        self.cfg = cfg
        self.status = status if status is not None else JobStatus()
        self.started_at_ms = None
        self.now_ms = lambda: int(time.time() * 1000)
        super().__init__(addr, Handler)

    @property
    def last_run_ms(self):
        return self.status.last_run_ms

    @last_run_ms.setter
    def last_run_ms(self, val):
        self.status.last_run_ms = val


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep the API quiet
        pass

    def do_GET(self):
        self.handle_request()

    def do_HEAD(self):
        self.handle_request()

    def handle_request(self):
        try:
            self._handle_request()
        finally:
            # Each request runs on its own thread with its own SQLite
            # connection; close it so finished threads do not leak handles.
            self.server.db.release()

    def _handle_request(self):
        parsed = self._parse_path(self.path)
        if parsed is None:
            self._send_json(404, {"error": "not found"})
            return
        kind = parsed["kind"]
        params = parsed["params"]
        try:
            if kind == "health":
                payload = self._health()
            elif kind == "verify":
                payload = self._verify(params)
            elif kind == "summary":
                payload = self._summary(params["vaddr"])
            elif kind == "stakers":
                payload = self._stakers(params["vaddr"])
            elif kind == "cycles":
                payload = self._cycles(params["vaddr"], params)
            elif kind == "epochs":
                payload = self._epochs(params["vaddr"])
            elif kind == "shares":
                payload = self._shares(params["vaddr"], params["cid"])
            elif kind == "rewards":
                payload = self._rewards(params["saddr"], params)
            else:  # pragma: no cover - defensive
                self._send_json(404, {"error": "not found"})
                return
        except NotFound as exc:
            self._send_json(404, {"error": str(exc)})
            return
        except Exception as exc:  # noqa: BLE001
            # Log the detail server-side; never echo internals to clients.
            print("api error on %s: %r" % (self.path, exc), file=sys.stderr)
            self._send_json(500, {"error": "internal error"})
            return
        self._send_json(200, payload)

    # ------------------------------------------------------------------ routes

    def _health(self):
        srv = self.server
        try:
            srv.db.conn.execute("SELECT 1")
            db_ok = True
        except Exception:
            db_ok = False

        now_ms = srv.now_ms() if callable(getattr(srv, "now_ms", None)) else int(time.time() * 1000)
        poll_seconds = srv.cfg.poll_seconds
        threshold_ms = 5 * poll_seconds * 1000

        last_run_ms = srv.last_run_ms
        started_at_ms = srv.started_at_ms

        if last_run_ms is not None:
            stale = (now_ms - last_run_ms) > threshold_ms
        elif started_at_ms is not None:
            stale = (now_ms - started_at_ms) > threshold_ms
        else:
            stale = False

        ok = bool(db_ok and not stale)

        snap = srv.status.snapshot()

        # Fetch staleness (2026-12-06): the scheduler ticks even when every
        # network fetch fails, so last_run_ms stayed fresh for 8 days of DNS
        # SERVFAIL while health said ok. A fetch job whose newest outcome is an
        # error and whose last success is older than 15 polls marks the
        # tracker stale for monitors.
        fetch_threshold_ms = 15 * poll_seconds * 1000
        fetch_stale = False
        for job_name in ("snapshot", "ingest"):
            j = snap["jobs"].get(job_name) or {}
            err_ms = j.get("last_error_ms")
            ok_ms = j.get("last_ok_ms")
            if err_ms is None or (ok_ms is not None and ok_ms >= err_ms):
                continue
            since = ok_ms if ok_ms is not None else started_at_ms
            if since is not None and (now_ms - since) > fetch_threshold_ms:
                fetch_stale = True
        ok = bool(ok and not fetch_stale)

        ingest_gaps = None
        if db_ok:
            try:
                raw_gaps = srv.db.get_meta("ingest_gaps")
                parsed = json.loads(raw_gaps) if raw_gaps else []
                ingest_gaps = len(parsed) if isinstance(parsed, list) else 0
            except Exception:
                ingest_gaps = None

        reward_age = None
        restake_age = None
        snapshot_age = None

        if db_ok:
            try:
                r_row = srv.db.conn.execute("SELECT MAX(ts_ms) FROM rewards").fetchone()
                if r_row and r_row[0] is not None:
                    reward_age = (now_ms - int(r_row[0])) / 1000.0

                rt_row = srv.db.conn.execute("SELECT MAX(ts_ms) FROM restake_txs").fetchone()
                if rt_row and rt_row[0] is not None:
                    restake_age = (now_ms - int(rt_row[0])) / 1000.0

                ss_row = srv.db.conn.execute("SELECT MAX(fetched_at_ms) FROM staker_snapshots").fetchone()
                if ss_row and ss_row[0] is not None:
                    snapshot_age = (now_ms - int(ss_row[0])) / 1000.0
            except Exception:
                pass

        return {
            "ok": ok,
            "db": srv.cfg.db_path(),
            "last_run_ms": last_run_ms,
            "jobs": snap["jobs"],
            "data_age_s": {
                "reward": reward_age,
                "restake": restake_age,
                "snapshot": snapshot_age,
            },
            "stale": stale,
            "fetch_stale": fetch_stale,
            "ingest_gaps": ingest_gaps,
        }

    def _verify(self, params):
        limit = _int_param(params, "limit", 50)
        before = _before_param(params, "before")
        rows, has_more = self.server.db.recent_cycles_before(
            self.server.cfg.validator_addr, limit, before
        )
        return {"cycles": [_cycle_json(r) for r in rows], "has_more": has_more}

    def _summary(self, vaddr):
        db = self.server.db
        snap = db.latest_validator_snapshot(vaddr)
        stakers = db.latest_staker_rows(vaddr)
        total_balance = sum(int(r["balance_luna"]) for r in stakers)
        fr = db.first_last_rewards(vaddr)
        summary = {
            "validator": vaddr,
            "snapshot": _row_dict(snap),
            "num_stakers": len(stakers),
            "staked_luna": total_balance,
            "rewards": {
                "count": int(fr["n"]) if fr else 0,
                "first_ts_ms": int(fr["first_ts"]) if fr and fr["first_ts"] else None,
                "last_ts_ms": int(fr["last_ts"]) if fr and fr["last_ts"] else None,
            },
        }
        return summary

    def _stakers(self, vaddr):
        rows = self.server.db.latest_staker_rows(vaddr)
        return {"stakers": [_staker_json(r) for r in rows]}

    def _cycles(self, vaddr, params):
        limit = _int_param(params, "limit", 50)
        before = _before_param(params, "before")
        rows, has_more = self.server.db.recent_cycles_before(
            vaddr, limit, before
        )
        return {"cycles": [_cycle_json(r) for r in rows], "has_more": has_more}

    def _epochs(self, vaddr):
        rows = self.server.db.epoch_stats(vaddr)
        return {"epochs": [dict(r) for r in rows]}

    def _shares(self, vaddr, cid):
        db = self.server.db
        cycle = db.get_cycle(cid)
        if cycle is None or _norm(cycle["validator"]) != _norm(vaddr):
            raise NotFound("cycle not found")
        shares = db.cycle_shares(cid)
        return {
            "cycle": _cycle_json(cycle),
            "shares": [_share_json(r) for r in shares],
        }

    def _rewards(self, saddr, params):
        limit = _int_param(params, "limit", 50)
        before = _before_param(params, "before")
        rows, has_more = self.server.db.staker_rewards_before(
            params.get("vaddr") or self.server.cfg.validator_addr, saddr, limit,
            before,
        )
        return {"rewards": [_reward_json(r) for r in rows], "has_more": has_more}

    # ------------------------------------------------------------------ helpers

    def _parse_path(self, path):
        raw = path.split("?", 1)
        path_only = raw[0]
        query = raw[1] if len(raw) > 1 else ""
        params = {}
        if query:
            for pair in query.split("&"):
                if "=" in pair:
                    k, _, v = pair.partition("=")
                    params.setdefault(urllib.parse.unquote_plus(k), []).append(
                        urllib.parse.unquote_plus(v)
                    )

        if path_only == "/api/health":
            return {"kind": "health", "params": params}
        if path_only == "/api/verify":
            return {"kind": "verify", "params": params}
        def unq(s):
            return urllib.parse.unquote(s)

        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/summary$", path_only
        )
        if m:
            return {"kind": "summary", "params": {"vaddr": unq(m.group("vaddr"))}}
        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/stakers$", path_only
        )
        if m:
            return {"kind": "stakers", "params": {"vaddr": unq(m.group("vaddr"))}}
        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/cycles$", path_only
        )
        if m:
            merged = dict(params)
            merged.update({"vaddr": unq(m.group("vaddr"))})
            return {"kind": "cycles", "params": merged}
        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/epochs$", path_only
        )
        if m:
            merged = dict(params)
            merged.update({"vaddr": unq(m.group("vaddr"))})
            return {"kind": "epochs", "params": merged}
        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/cycles/(?P<cid>[0-9]+)/shares$",
            path_only,
        )
        if m:
            return {
                "kind": "shares",
                "params": {"vaddr": unq(m.group("vaddr")), "cid": m.group("cid")},
            }
        m = re.match(
            r"^/api/validators/(?P<vaddr>[^/]+)/stakers/(?P<saddr>[^/]+)/rewards$",
            path_only,
        )
        if m:
            merged = dict(params)
            merged.update({
                "vaddr": unq(m.group("vaddr")),
                "saddr": unq(m.group("saddr")),
            })
            return {"kind": "rewards", "params": merged}
        return None

    def _send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class NotFound(Exception):
    pass


def _norm(addr):
    return (addr or "").replace(" ", "").upper()


def _int_param(params, key, default):
    val = _query(params, key, None)
    if val is None:
        return default
    try:
        return max(1, min(int(val), 500))
    except ValueError:
        return default


def _before_param(params, key):
    """Cursor parser: unlike _int_param this is NOT clamped to 500. Blocks and
    cycle ids are ~61 million on Albatross; clamping the cursor to 500 made
    every second page come back empty (regression caught on live data)."""
    val = _query(params, key, None)
    if val is None:
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _row_dict(row):
    if row is None:
        return None
    return {k: row[k] for k in row.keys()}


def _cycle_json(r):
    keys = r.keys() if hasattr(r, "keys") else ()
    return {
        "id": r["id"],
        "validator": r["validator"],
        "opened_block": r["opened_block"],
        "closed_block": r["closed_block"],
        "available_luna": r["available_luna"],
        "reserve_luna": r["reserve_luna"],
        "held_luna": r["held_luna"],
        "total_luna": r["total_luna"],
        "status": r["status"],
        "opened_at_ms": r["opened_at_ms"],
        "closed_at_ms": r["closed_at_ms"],
        "attribution": (r["attribution"] or "") if "attribution" in keys else "",
        "note": (r["note"] or "") if "note" in keys else "",
        # Carry rule (M1): undistributed balance after the cycle; null for
        # cycles closed before M1 and for PENDING ones.
        "carry_luna": r["carry_luna"] if "carry_luna" in keys else None,
        "fee_carry_luna": r["fee_carry_luna"] if "fee_carry_luna" in keys else None,
    }


def _staker_json(r):
    return {
        "validator": r["validator"],
        "address": r["address"],
        "fetched_at_ms": r["fetched_at_ms"],
        "balance_luna": r["balance_luna"],
        "inactive_luna": r["inactive_luna"],
    }


def _share_json(r):
    payload = {
        "cycle_id": r["cycle_id"],
        "staker_address": r["staker_address"],
        "expected_luna": r["expected_luna"],
        "actual_luna": r["actual_luna"],
        "tx_hash": r["tx_hash"],
        "ok": bool(r["ok"]),
    }
    if r["reason"]:
        payload["reason"] = r["reason"]
    return payload


def _reward_json(r):
    return {
        "staker_address": r["staker_address"],
        "block": r["block"],
        "amount_luna": r["amount_luna"],
        "tx_hash": r["tx_hash"],
        "ts_ms": r["ts_ms"],
    }


def serve(db, cfg, bind="0.0.0.0", port=None, status=None):
    port = cfg.port if port is None else port
    server = APIServer((bind, port), db, cfg, status=status)
    return server
