"""API route tests against a real http.server bound to a temp port."""

import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request

from tracker.api import serve
from tracker.config import Config
from tracker.db import DB

from tests.fake_rpc import (
    STAKER_A,
    STAKER_B,
    STAKER_C,
    VALIDATOR,
)

RESERVE = 100000


def make_env(data_dir):
    return {
        "RPC_URL": "http://127.0.0.1:1/unused",
        "STAKERS_URL_TEMPLATE": "http://127.0.0.1:1/stakers/{address}",
        "VALIDATORS_URL_TEMPLATE": "http://127.0.0.1:1/validators",
        "VALIDATOR_ADDR": VALIDATOR,
        "REWARD_ADDR": VALIDATOR,
        "RESERVE_LUNA": str(RESERVE),
        "DATA_DIR": data_dir,
        "PORT": "0",
    }


def seed(db):
    now = 1000000
    db.upsert_validator_snapshot(VALIDATOR, now, 100000000, 3, 0)
    db.upsert_staker_snapshot(VALIDATOR, STAKER_A, now, 40000000, 0)
    db.upsert_staker_snapshot(VALIDATOR, STAKER_B, now, 60000000, 0)
    db.upsert_reward(VALIDATOR, 100, 2000000, now, "tx-cb")
    cid = db.create_cycle(VALIDATOR, 100, now, 100000000, RESERVE)
    db.close_cycle(cid, 200, now + 1000, 1900000, 0, "VERIFIED")
    db.upsert_cycle_share(cid, STAKER_A, 760000, 760000, "tx-a", 1)
    db.upsert_cycle_share(cid, STAKER_B, 1140000, 1140000, "tx-b", 1)
    db.upsert_staker_reward(STAKER_A, 200, 760000, "tx-a", now)
    db.upsert_staker_reward(STAKER_B, 200, 1140000, "tx-b", now)
    db.set_meta("last_run_ms", str(now))
    return cid


class ApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.cfg = Config(make_env(self.dir))
        self.db = DB(self.cfg.db_path())
        self.cid = seed(self.db)

        cfg0 = Config(make_env(self.dir))
        self.server = serve(self.db, cfg0, bind="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.db.close()

    def _get(self, path):
        # Nimiq addresses contain spaces; percent-encode for the URL while
        # keeping query separators intact.
        path = urllib.parse.quote(path, safe="/?&=")
        with urllib.request.urlopen(
            "http://127.0.0.1:%s%s" % (self.port, path), timeout=5
        ) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_epochs_empty_then_populated(self):
        status, body = self._get("/api/validators/%s/epochs" % VALIDATOR)
        self.assertEqual(status, 200)
        self.assertEqual(body["epochs"], [])
        self.db.upsert_epoch_stats(
            VALIDATOR, 1352, 61819201, 61843200,
            42480, 155, 238, 141876466, 1,
        )
        status, body = self._get("/api/validators/%s/epochs" % VALIDATOR)
        self.assertEqual(status, 200)
        self.assertEqual(len(body["epochs"]), 1)
        e = body["epochs"][0]
        self.assertEqual(e["epoch"], 1352)
        self.assertEqual(e["produced"], 155)
        self.assertEqual(e["micro_total"], 42480)
        self.assertEqual(e["reward_count"], 238)

    def test_health(self):
        status, body = self._get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["db"], self.cfg.db_path())
        self.assertIn("jobs", body)
        self.assertIn("data_age_s", body)
        self.assertFalse(body["stale"])
        self.assertIsNone(body["last_run_ms"])
        for job_name in ("snapshot", "ingest", "cycle_close", "verify"):
            self.assertIn(job_name, body["jobs"])
            j = body["jobs"][job_name]
            self.assertIn("last_ok_ms", j)
            self.assertIn("last_error", j)
            self.assertIn("last_error_ms", j)
        for field in ("reward", "restake", "snapshot"):
            self.assertIn(field, body["data_age_s"])
        # In seed(), a reward at ts_ms=1000000 and snapshot at ts_ms=1000000 were seeded
        self.assertIsNotNone(body["data_age_s"]["reward"])
        self.assertIsNotNone(body["data_age_s"]["snapshot"])
        self.assertIsNone(body["data_age_s"]["restake"])

    def test_health_stale_flips_ok_to_false(self):
        now = 2_000_000_000
        poll_s = self.cfg.poll_seconds  # 60s
        threshold_ms = 5 * poll_s * 1000  # 300,000 ms = 300s
        self.server.now_ms = lambda: now

        # Case 1: last_run_ms within threshold -> not stale, ok is True
        self.server.last_run_ms = now - 10_000
        status, body = self._get("/api/health")
        self.assertEqual(status, 200)
        self.assertFalse(body["stale"])
        self.assertTrue(body["ok"])

        # Case 2: last_run_ms older than 5 * poll_seconds -> stale is True, ok is False
        self.server.last_run_ms = now - (threshold_ms + 1000)
        status, body = self._get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["stale"])
        self.assertFalse(body["ok"])

        # Case 3: last_run_ms is None, started_at_ms older than 5 * poll_seconds -> stale is True, ok is False
        self.server.last_run_ms = None
        self.server.started_at_ms = now - (threshold_ms + 1000)
        status, body = self._get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["stale"])
        self.assertFalse(body["ok"])

        # Case 4: last_run_ms is None, started_at_ms is fresh (e.g. 5s ago) -> not stale, ok is True
        self.server.started_at_ms = now - 5000
        status, body = self._get("/api/health")
        self.assertEqual(status, 200)
        self.assertFalse(body["stale"])
        self.assertTrue(body["ok"])

    def test_health_fetch_stale_flips_ok_to_false(self):
        # 2026-12-06: DNS SERVFAIL for 8 days, scheduler still ticking, health
        # said ok. A fetch job failing for > 15 polls must flip ok to false.
        now = 2_000_000_000
        poll_ms = self.cfg.poll_seconds * 1000
        self.server.now_ms = lambda: now
        self.server.last_run_ms = now - 1000          # scheduler alive
        st = self.server.status

        # Recent error after an old success, inside the 15-poll window: ok.
        st.record_ok("snapshot", now - 5 * poll_ms)
        st.record_error("snapshot", "name resolution", now - 1000)
        status, body = self._get("/api/health")
        self.assertFalse(body["fetch_stale"])
        self.assertTrue(body["ok"])

        # Last success older than 15 polls and newest outcome an error: stale.
        st.record_ok("snapshot", now - 16 * poll_ms)
        status, body = self._get("/api/health")
        self.assertTrue(body["fetch_stale"])
        self.assertFalse(body["ok"])
        self.assertFalse(body["stale"])                # tick flag unchanged

        # A success after the error clears it.
        st.record_ok("snapshot", now - 500)
        status, body = self._get("/api/health")
        self.assertFalse(body["fetch_stale"])
        self.assertTrue(body["ok"])

    def test_health_reports_ingest_gap_count(self):
        status, body = self._get("/api/health")
        self.assertEqual(body["ingest_gaps"], 0)
        self.db.set_meta("ingest_gaps", json.dumps([{"cursor": "x", "floor": 1}]))
        status, body = self._get("/api/health")
        self.assertEqual(body["ingest_gaps"], 1)

    def test_scheduler_job_isolation(self):
        from unittest.mock import Mock
        from tracker.api import JobStatus
        from tracker.main import _run_scheduler

        status = JobStatus()
        stop_event = threading.Event()

        jobs = Mock()
        jobs.run_snapshot.side_effect = RuntimeError("stakers-API timeout")
        jobs.run_ingest.return_value = None
        jobs.run_cycle_close.return_value = None
        jobs.run_verify.side_effect = lambda: stop_event.set()

        _run_scheduler(jobs, self.db, stop_event, 0, status=status)

        # Ingest, cycle_close, and verify should still have executed
        jobs.run_ingest.assert_called_once()
        jobs.run_cycle_close.assert_called_once()
        jobs.run_verify.assert_called_once()

        snap = status.snapshot()
        self.assertEqual(snap["jobs"]["snapshot"]["last_error"], "stakers-API timeout")
        self.assertIsNotNone(snap["jobs"]["snapshot"]["last_error_ms"])
        self.assertIsNotNone(snap["jobs"]["ingest"]["last_ok_ms"])
        self.assertIsNotNone(snap["jobs"]["cycle_close"]["last_ok_ms"])
        self.assertIsNotNone(snap["jobs"]["verify"]["last_ok_ms"])
        self.assertIsNotNone(snap["last_run_ms"])

    def test_summary(self):
        status, body = self._get("/api/validators/%s/summary" % VALIDATOR)
        self.assertEqual(status, 200)
        self.assertEqual(body["validator"], VALIDATOR)
        self.assertEqual(body["num_stakers"], 2)
        self.assertEqual(body["staked_luna"], 100000000)
        self.assertEqual(body["rewards"]["count"], 1)

    def test_stakers(self):
        status, body = self._get("/api/validators/%s/stakers" % VALIDATOR)
        self.assertEqual(status, 200)
        addresses = {s["address"] for s in body["stakers"]}
        self.assertEqual(addresses, {STAKER_A, STAKER_B})
        # Order by balance desc: B (60NIM) before A (40NIM).
        self.assertEqual(body["stakers"][0]["address"], STAKER_B)

    def test_cycles(self):
        status, body = self._get(
            "/api/validators/%s/cycles?limit=10" % VALIDATOR
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(body["cycles"]), 1)
        c = body["cycles"][0]
        self.assertEqual(c["status"], "VERIFIED")
        self.assertEqual(c["available_luna"], 1900000)

    def test_shares(self):
        status, body = self._get(
            "/api/validators/%s/cycles/%s/shares" % (VALIDATOR, self.cid)
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["cycle"]["status"], "VERIFIED")
        self.assertEqual(len(body["shares"]), 2)
        ok = {s["staker_address"]: s["ok"] for s in body["shares"]}
        self.assertTrue(all(ok.values()))

    def test_rewards(self):
        status, body = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=10" % (VALIDATOR, STAKER_A)
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(body["rewards"]), 1)
        self.assertEqual(body["rewards"][0]["amount_luna"], 760000)

    def test_rewards_limit_is_honored(self):
        """Regression: query-string limit was dropped, so the API always
        returned up to 50 rows (the page said "last 10" but rendered 50)."""
        for i in range(5):
            self.db.upsert_staker_reward(STAKER_A, 300 + i, 100000 + i, "tx-%d" % i, 1000 + i)
        status, body = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=3" % (VALIDATOR, STAKER_A)
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(body["rewards"]), 3)
        self.assertTrue(body["has_more"])
        # Newest first (ordered by block desc).
        blocks = [r["block"] for r in body["rewards"]]
        self.assertEqual(blocks, sorted(blocks, reverse=True))

    def test_rewards_before_cursor(self):
        for i in range(5):
            self.db.upsert_staker_reward(STAKER_C, 400 + i, 200000 + i, "tx-%d" % i, 1000 + i)
        # First page: latest 2 (blocks 404, 403).
        status, p1 = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=2" % (VALIDATOR, STAKER_C)
        )
        self.assertEqual([r["block"] for r in p1["rewards"]], [404, 403])
        self.assertTrue(p1["has_more"])
        # Second page: before block 403 -> blocks 402, 401.
        status, p2 = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=2&before=403" % (VALIDATOR, STAKER_C)
        )
        self.assertEqual([r["block"] for r in p2["rewards"]], [402, 401])
        self.assertTrue(p2["has_more"])
        # Third page: before 401 -> just 400, no more.
        status, p3 = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=2&before=401" % (VALIDATOR, STAKER_C)
        )
        self.assertEqual([r["block"] for r in p3["rewards"]], [400])
        self.assertFalse(p3["has_more"])

    def test_rewards_before_cursor_large_blocks(self):
        """Regression: _int_param clamped `before` to 500, but real Albatross
        block numbers are ~61M, so every page-2 request came back empty.
        Cursor parsing must NOT go through the 500 clamp."""
        # Blocks in the 61M range, straddling the old clamp.
        big = 61_800_000
        for i in range(5):
            self.db.upsert_staker_reward(STAKER_C, big + i, 300000 + i, "tx-%d" % i, 2000 + i)
        status, p1 = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=2" % (VALIDATOR, STAKER_C)
        )
        self.assertEqual([r["block"] for r in p1["rewards"]], [big + 4, big + 3])
        status, p2 = self._get(
            "/api/validators/%s/stakers/%s/rewards?limit=2&before=%d" % (VALIDATOR, STAKER_C, big + 3)
        )
        self.assertEqual(status, 200)
        self.assertEqual([r["block"] for r in p2["rewards"]], [big + 2, big + 1])
        self.assertTrue(p2["has_more"])

    def test_cycles_has_more_and_before(self):
        # 1 seeded cycle + 2 here = 3 total.
        cid2 = self.db.create_cycle(VALIDATOR, 300, 300000, 100000000, RESERVE)
        self.db.close_cycle(cid2, 400, 400000, 1000000, 0, "VERIFIED")
        cid3 = self.db.create_cycle(VALIDATOR, 500, 500000, 100000000, RESERVE)
        self.db.close_cycle(cid3, 600, 600000, 1000000, 0, "VERIFIED")
        status, body = self._get(
            "/api/validators/%s/cycles?limit=2" % VALIDATOR
        )
        self.assertEqual(status, 200)
        ids = [c["id"] for c in body["cycles"]]
        self.assertEqual(ids, sorted(ids, reverse=True))
        self.assertEqual(len(ids), 2)
        self.assertTrue(body["has_more"])
        status, p2 = self._get(
            "/api/validators/%s/cycles?limit=2&before=%d" % (VALIDATOR, ids[-1])
        )
        self.assertEqual(len(p2["cycles"]), 1)
        self.assertFalse(p2["has_more"])

    def test_verify_route(self):
        status, body = self._get("/api/verify?limit=10")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["cycles"]), 1)
        self.assertEqual(body["cycles"][0]["status"], "VERIFIED")

    def test_missing_route_is_404(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/api/validators/%s/nope" % VALIDATOR)
        self.assertEqual(ctx.exception.code, 404)
        err = json.loads(ctx.exception.read().decode("utf-8"))
        self.assertEqual(err["error"], "not found")

    def test_unknown_cycle_shares(self):
        # 2026-10-19 (F16): an unknown cycle is a 404, not a 200 with an
        # error body.
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/api/validators/%s/cycles/99999/shares" % VALIDATOR)
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
