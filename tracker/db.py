"""SQLite persistence layer for the Nimiq Staking Rewards Tracker.

Uses WAL mode for concurrency between the scheduler thread and the read-only
HTTP API thread. All writes are idempotent upserts. Money values are integer
lunas throughout (1 NIM = 1e5 lunas).
"""

import os
import sqlite3
import threading
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

CREATE TABLE IF NOT EXISTS validator_snapshots (
  validator TEXT,
  fetched_at_ms INTEGER,
  total_luna INTEGER,
  num_stakers INTEGER,
  deposit_luna INTEGER
);

CREATE TABLE IF NOT EXISTS staker_snapshots (
  validator TEXT,
  address TEXT,
  fetched_at_ms INTEGER,
  balance_luna INTEGER,
  inactive_luna INTEGER,
  PRIMARY KEY (validator, address, fetched_at_ms)
);

CREATE TABLE IF NOT EXISTS rewards (
  validator TEXT,
  block INTEGER,
  amount_luna INTEGER,
  ts_ms INTEGER,
  tx_hash TEXT,
  PRIMARY KEY (validator, block)
);

CREATE TABLE IF NOT EXISTS cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  validator TEXT,
  opened_block INTEGER,
  closed_block INTEGER,
  available_luna INTEGER,
  reserve_luna INTEGER,
  held_luna INTEGER DEFAULT 0,
  total_luna INTEGER,
  status TEXT CHECK (status IN ('PENDING','VERIFIED','MISMATCH','SKIPPED')),
  opened_at_ms INTEGER,
  closed_at_ms INTEGER,
  attribution TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  carry_luna INTEGER,
  fee_carry_luna INTEGER
);

CREATE TABLE IF NOT EXISTS cycle_shares (
  cycle_id INTEGER REFERENCES cycles(id),
  staker_address TEXT,
  expected_luna INTEGER,
  actual_luna INTEGER,
  tx_hash TEXT,
  ok INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (cycle_id, staker_address)
);

CREATE TABLE IF NOT EXISTS staker_rewards (
  validator TEXT NOT NULL DEFAULT '',
  staker_address TEXT,
  block INTEGER,
  amount_luna INTEGER,
  tx_hash TEXT,
  ts_ms INTEGER,
  PRIMARY KEY (staker_address, block, tx_hash)
);

CREATE INDEX IF NOT EXISTS idx_staker_rewards_addr
  ON staker_rewards(staker_address, ts_ms);

CREATE TABLE IF NOT EXISTS restake_txs (
  validator TEXT, block INTEGER, to_addr TEXT, amount_luna INTEGER, ts_ms INTEGER,
  tx_hash TEXT, PRIMARY KEY (validator, block, to_addr, tx_hash)
);

CREATE TABLE IF NOT EXISTS epoch_stats (
  validator TEXT,
  epoch INTEGER,
  start_block INTEGER,
  end_block INTEGER,
  micro_total INTEGER,
  produced INTEGER,
  reward_count INTEGER,
  reward_sum_luna INTEGER,
  updated_at_ms INTEGER,
  PRIMARY KEY (validator, epoch)
);

-- Catch-up drain performance (2026-09-30 review): batch-finding and
-- window scans on restake_txs plus validator-snapshot anchoring run once
-- per closed cycle (up to max_close_per_tick per poll); unindexed they
-- full-scan (~25 ms/scan measured at 167k rows vs 0.1 ms indexed).
CREATE INDEX IF NOT EXISTS idx_rt_block ON restake_txs (validator, block);
CREATE INDEX IF NOT EXISTS idx_vs_lookup ON validator_snapshots (validator, fetched_at_ms);
-- Bounded-attribution drain (2026-10-06): the balance/address lookups run
-- per (staker x window) on staker_snapshots (~150k+ rows live) and the
-- walk-back ingest + bounded window scans hit rewards by (validator, block).
CREATE INDEX IF NOT EXISTS idx_ss_v_addr_ts ON staker_snapshots (validator, address, fetched_at_ms);
CREATE INDEX IF NOT EXISTS idx_ss_v_ts ON staker_snapshots (validator, fetched_at_ms);
CREATE INDEX IF NOT EXISTS idx_rw_v_block ON rewards (validator, block);
"""


BUSY_TIMEOUT_MS = 5000


class DB:
    """One SQLite connection PER THREAD (2026-10-19 review, F8).

    The scheduler thread writes; every API request runs on its own
    ThreadingHTTPServer thread and reads. A single shared connection made
    API reads run inside the writer's open transaction (seeing half-written
    state) and risked "SQL statements in progress" errors on commit. WAL lets
    each thread's own connection read a consistent snapshot while the writer
    commits. `self.conn` resolves to the calling thread's connection; request
    threads call release() when done so short-lived threads do not leak.
    """

    def __init__(self, db_path):
        self.db_path = db_path
        parent = os.path.dirname(db_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._local = threading.local()
        self._all = set()
        self._all_lock = threading.Lock()
        conn = self.conn
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)
        conn.commit()
        self._migrate()

    def _connect(self):
        conn = sqlite3.connect(
            self.db_path, check_same_thread=False,
            timeout=BUSY_TIMEOUT_MS / 1000.0,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=%d" % BUSY_TIMEOUT_MS)
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @property
    def conn(self):
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._connect()
            self._local.conn = conn
            with self._all_lock:
                self._all.add(conn)
        return conn

    def release(self):
        """Close the calling thread's connection (API request threads)."""
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            self._local.conn = None
            with self._all_lock:
                self._all.discard(conn)
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    def _migrate(self):
        cols = {
            r["name"] for r in self.conn.execute(
                "PRAGMA table_info(cycle_shares)"
            ).fetchall()
        }
        if "reason" not in cols:
            self.conn.execute(
                "ALTER TABLE cycle_shares ADD COLUMN reason TEXT NOT NULL DEFAULT ''"
            )
        rcols = {
            r["name"] for r in self.conn.execute(
                "PRAGMA table_info(restake_txs)"
            ).fetchall()
        }
        if "staker_address" not in rcols:
            self.conn.execute(
                "ALTER TABLE restake_txs ADD COLUMN staker_address TEXT NOT NULL DEFAULT ''"
            )
        srcols = {
            r["name"] for r in self.conn.execute(
                "PRAGMA table_info(staker_rewards)"
            ).fetchall()
        }
        if "validator" not in srcols:
            self.conn.execute(
                "ALTER TABLE staker_rewards ADD COLUMN validator TEXT NOT NULL DEFAULT ''"
            )
        ccols = {
            r["name"] for r in self.conn.execute(
                "PRAGMA table_info(cycles)"
            ).fetchall()
        }
        if "attribution" not in ccols:
            self.conn.execute(
                "ALTER TABLE cycles ADD COLUMN attribution TEXT NOT NULL DEFAULT ''"
            )
        if "note" not in ccols:
            self.conn.execute(
                "ALTER TABLE cycles ADD COLUMN note TEXT NOT NULL DEFAULT ''"
            )
        # cycles.status grew a 'SKIPPED' value for degenerate windows (payouts
        # in a sub-60-block slice cannot contain the funding coinbase, so the
        # cycle cannot be verified and must not be MISMATCH). SQLite cannot
        # ALTER a CHECK constraint, so rebuild the table when the old
        # constraint is present.
        csql = self.conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='cycles'"
        ).fetchone()
        if csql is not None and "SKIPPED" not in (csql["sql"] or ""):
            self.conn.execute("PRAGMA foreign_keys=OFF")
            try:
                self.conn.executescript(
                    """
                    CREATE TABLE cycles_mig (
                      id INTEGER PRIMARY KEY AUTOINCREMENT,
                      validator TEXT,
                      opened_block INTEGER,
                      closed_block INTEGER,
                      available_luna INTEGER,
                      reserve_luna INTEGER,
                      held_luna INTEGER DEFAULT 0,
                      total_luna INTEGER,
                      status TEXT CHECK (status IN ('PENDING','VERIFIED','MISMATCH','SKIPPED')),
                      opened_at_ms INTEGER,
                      closed_at_ms INTEGER,
                      attribution TEXT NOT NULL DEFAULT '',
                      note TEXT NOT NULL DEFAULT ''
                    );
                    INSERT INTO cycles_mig (id, validator, opened_block, closed_block,
                      available_luna, reserve_luna, held_luna, total_luna, status,
                      opened_at_ms, closed_at_ms, attribution, note)
                      SELECT id, validator, opened_block, closed_block,
                      available_luna, reserve_luna, held_luna, total_luna, status,
                      opened_at_ms, closed_at_ms, attribution, note FROM cycles;
                    DROP TABLE cycles;
                    ALTER TABLE cycles_mig RENAME TO cycles;
                    """
                )
                self.conn.commit()
            finally:
                self.conn.execute("PRAGMA foreign_keys=ON")
        # Carry-aware verification (M1): undistributed balance after each
        # cycle. Added AFTER the SKIPPED rebuild above so a rebuild of a very
        # old table cannot drop them. NULL = closed before M1 (no baseline).
        ccols = {
            r["name"] for r in self.conn.execute(
                "PRAGMA table_info(cycles)"
            ).fetchall()
        }
        if "carry_luna" not in ccols:
            self.conn.execute("ALTER TABLE cycles ADD COLUMN carry_luna INTEGER")
        if "fee_carry_luna" not in ccols:
            self.conn.execute("ALTER TABLE cycles ADD COLUMN fee_carry_luna INTEGER")
        self.conn.commit()

    def close(self):
        with self._all_lock:
            conns = list(self._all)
            self._all.clear()
        for conn in conns:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        self._local = threading.local()

    # ---- meta ----

    def set_meta(self, key, value):
        self.conn.execute(
            "INSERT INTO meta(k, v) VALUES(?, ?) "
            "ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            (key, str(value)),
        )
        self.conn.commit()

    def get_meta(self, key):
        row = self.conn.execute(
            "SELECT v FROM meta WHERE k=?", (key,)
        ).fetchone()
        if row is None:
            return None
        return row["v"]

    # ---- validator snapshots ----

    def upsert_validator_snapshot(self, validator, fetched_at_ms, total_luna,
                                  num_stakers, deposit_luna):
        self.conn.execute(
            "INSERT OR REPLACE INTO validator_snapshots "
            "(validator, fetched_at_ms, total_luna, num_stakers, deposit_luna) "
            "VALUES (?, ?, ?, ?, ?)",
            (validator, fetched_at_ms, total_luna, num_stakers, deposit_luna),
        )
        self.conn.commit()

    def latest_validator_snapshot(self, validator):
        row = self.conn.execute(
            "SELECT * FROM validator_snapshots WHERE validator=? "
            "ORDER BY fetched_at_ms DESC LIMIT 1",
            (validator,),
        ).fetchone()
        return row

    def validator_snapshot_at(self, validator, at_or_before_ms):
        """Latest validator snapshot at or before at_or_before_ms, or None.
        Anchors historical cycles' fallback denominator to the window's own
        era instead of today's total."""
        row = self.conn.execute(
            "SELECT * FROM validator_snapshots WHERE validator=? "
            "AND fetched_at_ms<=? ORDER BY fetched_at_ms DESC LIMIT 1",
            (validator, at_or_before_ms),
        ).fetchone()
        return row

    # ---- staker snapshots ----

    def upsert_staker_snapshot(self, validator, address, fetched_at_ms,
                              balance_luna, inactive_luna):
        self.conn.execute(
            "INSERT OR REPLACE INTO staker_snapshots "
            "(validator, address, fetched_at_ms, balance_luna, inactive_luna) "
            "VALUES (?, ?, ?, ?, ?)",
            (validator, address, fetched_at_ms, balance_luna, inactive_luna),
        )
        self.conn.commit()

    def staker_snapshot_at(self, validator, address, at_ms):
        """Return the latest snapshot for (validator, address) at or before
        at_ms, or None."""
        row = self.conn.execute(
            "SELECT * FROM staker_snapshots WHERE validator=? AND address=? "
            "AND fetched_at_ms <= ? ORDER BY fetched_at_ms DESC LIMIT 1",
            (validator, address, at_ms),
        ).fetchone()
        return row

    def staker_balance_at(self, validator, address, at_or_before_ms):
        """Last snapshot balance for (validator, address) at or before
        at_or_before_ms, or None."""
        row = self.conn.execute(
            "SELECT balance_luna FROM staker_snapshots WHERE validator=? AND address=? "
            "AND fetched_at_ms <= ? ORDER BY fetched_at_ms DESC LIMIT 1",
            (validator, address, at_or_before_ms),
        ).fetchone()
        return int(row["balance_luna"]) if row else None

    def staker_balance_after(self, validator, address, after_ms, before_ms=None):
        """First snapshot balance for (validator, address) strictly after
        after_ms, or None. When before_ms is given, only snapshots in
        (after_ms, before_ms] qualify - the window's own closing time, so a
        staker who joined AFTER this window does not fake a close-side
        balance with their later snapshots."""
        if before_ms is None:
            row = self.conn.execute(
                "SELECT balance_luna FROM staker_snapshots WHERE validator=? AND address=? "
                "AND fetched_at_ms > ? ORDER BY fetched_at_ms ASC LIMIT 1",
                (validator, address, after_ms),
            ).fetchone()
        else:
            row = self.conn.execute(
                "SELECT balance_luna FROM staker_snapshots WHERE validator=? AND address=? "
                "AND fetched_at_ms > ? AND fetched_at_ms <= ? "
                "ORDER BY fetched_at_ms ASC LIMIT 1",
                (validator, address, after_ms, before_ms),
            ).fetchone()
        return int(row["balance_luna"]) if row else None

    def staker_addresses_at(self, validator, at_or_before_ms):
        """Set of staker addresses present (snapshotted) at or before
        at_or_before_ms."""
        rows = self.conn.execute(
            "SELECT DISTINCT address FROM staker_snapshots WHERE validator=? "
            "AND fetched_at_ms <= ?",
            (validator, at_or_before_ms),
        ).fetchall()
        return {r["address"] for r in rows}

    def staker_addresses_after(self, validator, after_ms, before_ms=None):
        """Set of staker addresses present (snapshotted) strictly after
        after_ms. When before_ms is given the window is bounded:
        fetched_at_ms in (after_ms, before_ms]."""
        if before_ms is None:
            rows = self.conn.execute(
                "SELECT DISTINCT address FROM staker_snapshots WHERE validator=? "
                "AND fetched_at_ms > ?",
                (validator, after_ms),
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT DISTINCT address FROM staker_snapshots WHERE validator=? "
                "AND fetched_at_ms > ? AND fetched_at_ms <= ?",
                (validator, after_ms, before_ms),
            ).fetchall()
        return {r["address"] for r in rows}

    # ---- election weighting (epoch-start snapshot ladder) ----

    def first_reward_ts_in_range(self, validator, start_block, end_block_exclusive):
        """Timestamp of the earliest rewards row with
        start_block <= block < end_block_exclusive, or None. Anchors the
        epoch-start time for election weighting."""
        row = self.conn.execute(
            "SELECT ts_ms FROM rewards WHERE validator=? AND block>=? AND block<? "
            "AND ts_ms IS NOT NULL ORDER BY block ASC LIMIT 1",
            (validator, start_block, end_block_exclusive),
        ).fetchone()
        return int(row["ts_ms"]) if row else None

    def first_restake_ts_in_range(self, validator, start_block, end_block_exclusive):
        """Timestamp of the earliest restake_txs row with
        start_block <= block < end_block_exclusive, or None. Fallback epoch
        start anchor when the epoch's first reward is not stored."""
        row = self.conn.execute(
            "SELECT ts_ms FROM restake_txs WHERE validator=? AND block>=? AND block<? "
            "AND ts_ms IS NOT NULL ORDER BY block ASC LIMIT 1",
            (validator, start_block, end_block_exclusive),
        ).fetchone()
        return int(row["ts_ms"]) if row else None

    def staker_poll_rows(self, validator, from_ms, to_ms_exclusive, last=False):
        """Rows of ONE snapshot poll inside [from_ms, to_ms_exclusive): the
        earliest poll (or the latest with last=True). Every poll writes all
        its staker rows with one shared fetched_at_ms, so a single poll is the
        ladder state at that moment; a staker who first appears in a LATER
        poll of the window joined after it. [] when the window has no poll."""
        agg = "MAX" if last else "MIN"
        row = self.conn.execute(
            "SELECT %s(fetched_at_ms) AS t FROM staker_snapshots WHERE validator=? "
            "AND fetched_at_ms>=? AND fetched_at_ms<?" % agg,
            (validator, from_ms, to_ms_exclusive),
        ).fetchone()
        if row is None or row["t"] is None:
            return []
        return self.conn.execute(
            "SELECT * FROM staker_snapshots WHERE validator=? AND fetched_at_ms=?",
            (validator, int(row["t"])),
        ).fetchall()

    def latest_staker_rows(self, validator):
        """Latest snapshot per staker address, ordered by balance desc."""
        rows = self.conn.execute(
            "SELECT s1.* FROM staker_snapshots s1 "
            "JOIN (SELECT address, MAX(fetched_at_ms) AS m FROM staker_snapshots "
            "      WHERE validator=? GROUP BY address) s2 "
            "ON s1.address = s2.address AND s1.fetched_at_ms = s2.m "
            "WHERE s1.validator=? ORDER BY s1.balance_luna DESC",
            (validator, validator),
        ).fetchall()
        return rows

    # ---- rewards ----

    def upsert_reward(self, validator, block, amount_luna, ts_ms, tx_hash):
        self.conn.execute(
            "INSERT OR REPLACE INTO rewards "
            "(validator, block, amount_luna, ts_ms, tx_hash) "
            "VALUES (?, ?, ?, ?, ?)",
            (validator, block, amount_luna, ts_ms, tx_hash),
        )
        self.conn.commit()

    def rewards_in_window(self, validator, start_block, end_block):
        """Rewards with start_block < block <= end_block."""
        rows = self.conn.execute(
            "SELECT * FROM rewards WHERE validator=? AND block>? AND block<=? "
            "ORDER BY block ASC",
            (validator, start_block, end_block),
        ).fetchall()
        return rows

    def first_last_rewards(self, validator):
        row = self.conn.execute(
            "SELECT MIN(ts_ms) AS first_ts, MAX(ts_ms) AS last_ts, "
            "COUNT(*) AS n FROM rewards WHERE validator=?",
            (validator,),
        ).fetchone()
        return row

    def rewards_since(self, validator, since_block):
        rows = self.conn.execute(
            "SELECT * FROM rewards WHERE validator=? AND block>=? ORDER BY block ASC",
            (validator, since_block),
        ).fetchall()
        return rows

    # ---- cycles ----

    def create_cycle(self, validator, opened_block, opened_at_ms, total_luna,
                     reserve_luna):
        cur = self.conn.execute(
            "INSERT INTO cycles "
            "(validator, opened_block, opened_at_ms, total_luna, reserve_luna, status) "
            "VALUES (?, ?, ?, ?, ?, 'PENDING')",
            (validator, opened_block, opened_at_ms, total_luna, reserve_luna),
        )
        self.conn.commit()
        return cur.lastrowid

    def latest_pending_cycle(self, validator):
        row = self.conn.execute(
            "SELECT * FROM cycles WHERE validator=? AND status='PENDING' "
            "ORDER BY id DESC LIMIT 1",
            (validator,),
        ).fetchone()
        return row

    def latest_closed_cycle_any(self, validator):
        """Most recent closed cycle of any status (VERIFIED, MISMATCH,
        SKIPPED) - the anchor for chaining the successor cycle's window."""
        row = self.conn.execute(
            "SELECT * FROM cycles WHERE validator=? AND status IN "
            "('VERIFIED','MISMATCH','SKIPPED') "
            "ORDER BY id DESC LIMIT 1",
            (validator,),
        ).fetchone()
        return row

    def first_restake_ts_after(self, validator, block):
        """Timestamp of the first restake tx strictly after block, or None."""
        row = self.conn.execute(
            "SELECT ts_ms FROM restake_txs WHERE validator=? AND block>? "
            "AND ts_ms IS NOT NULL ORDER BY block ASC LIMIT 1",
            (validator, block),
        ).fetchone()
        return int(row["ts_ms"]) if row else None

    def latest_closed_cycle(self, validator):
        row = self.conn.execute(
            "SELECT * FROM cycles WHERE validator=? AND status IN "
            "('VERIFIED','MISMATCH') ORDER BY id DESC LIMIT 1",
            (validator,),
        ).fetchone()
        return row

    def close_cycle(self, cycle_id, closed_block, closed_at_ms, available_luna,
                    held_luna, status, attribution="", note="", carry_luna=None,
                    fee_carry_luna=None):
        self.conn.execute(
            "UPDATE cycles SET closed_block=?, closed_at_ms=?, available_luna=?, "
            "held_luna=?, status=?, attribution=?, note=?, carry_luna=?, "
            "fee_carry_luna=? WHERE id=?",
            (closed_block, closed_at_ms, available_luna, held_luna, status,
             attribution, note, carry_luna, fee_carry_luna, cycle_id),
        )
        self.conn.commit()

    def max_recent_reward(self, validator, at_block, n=10):
        """Largest single coinbase among the last n rewards at or before
        at_block (the carry limit's unit), or None when there are none."""
        row = self.conn.execute(
            "SELECT MAX(amount_luna) AS m FROM (SELECT amount_luna FROM rewards "
            "WHERE validator=? AND block<=? ORDER BY block DESC LIMIT ?)",
            (validator, at_block, n),
        ).fetchone()
        return row["m"] if row is not None else None

    def get_cycle(self, cycle_id):
        row = self.conn.execute(
            "SELECT * FROM cycles WHERE id=?", (cycle_id,)
        ).fetchone()
        return row

    def recent_cycles(self, validator, limit):
        rows, _ = self.recent_cycles_before(validator, limit, None)
        return rows

    def recent_cycles_before(self, validator, limit, before_id):
        """Latest `limit` cycles, optionally strictly older than `before_id`.
        Returns (rows, has_more) where has_more is True when older rows exist."""
        if before_id is not None:
            rows = self.conn.execute(
                "SELECT * FROM cycles WHERE validator=? AND id<? "
                "ORDER BY id DESC LIMIT ?",
                (validator, before_id, limit),
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT * FROM cycles WHERE validator=? "
                "ORDER BY id DESC LIMIT ?",
                (validator, limit),
            ).fetchall()
        # has_more is true if any cycle has a smaller id than the oldest shown.
        if not rows:
            return rows, False
        oldest = rows[-1]["id"]
        older = self.conn.execute(
            "SELECT 1 FROM cycles WHERE validator=? AND id<? LIMIT 1",
            (validator, oldest),
        ).fetchone()
        return rows, older is not None

    # ---- cycle shares ----

    def upsert_cycle_share(self, cycle_id, staker_address, expected_luna,
                           actual_luna, tx_hash, ok, reason=""):
        self.conn.execute(
            "INSERT OR REPLACE INTO cycle_shares "
            "(cycle_id, staker_address, expected_luna, actual_luna, tx_hash, ok, reason) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (cycle_id, staker_address, expected_luna, actual_luna, tx_hash,
             ok, reason),
        )
        self.conn.commit()

    def clear_cycle_shares(self, cycle_id):
        self.conn.execute(
            "DELETE FROM cycle_shares WHERE cycle_id=?", (cycle_id,)
        )
        self.conn.commit()

    def cycle_shares(self, cycle_id):
        rows = self.conn.execute(
            "SELECT * FROM cycle_shares WHERE cycle_id=? ORDER BY staker_address ASC",
            (cycle_id,),
        ).fetchall()
        return rows

    # ---- staker rewards (G1 ledger) ----

    def upsert_staker_reward(self, staker_address, block, amount_luna, tx_hash,
                             ts_ms):
        self.conn.execute(
            "INSERT OR REPLACE INTO staker_rewards "
            "(staker_address, block, amount_luna, tx_hash, ts_ms) "
            "VALUES (?, ?, ?, ?, ?)",
            (staker_address, block, amount_luna, tx_hash, ts_ms),
        )
        self.conn.commit()

    def credit_staker_reward(self, staker_address, block, amount_luna, tx_hash,
                             ts_ms, validator=""):
        """One credit per (staker, cycle-closing block). Re-verification may
        upgrade a share's tx_hash from the boundary stand-in to the staker's
        real AddStake hash; a bare upsert would leave BOTH rows (the PK includes
        tx_hash), duplicating the credit on the ledger. Delete-then-insert keeps
        the credit singular and always carries the freshest hash."""
        self.conn.execute(
            "DELETE FROM staker_rewards WHERE staker_address=? AND block=?",
            (staker_address, block),
        )
        self.conn.execute(
            "INSERT INTO staker_rewards "
            "(validator, staker_address, block, amount_luna, tx_hash, ts_ms) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (validator, staker_address, block, amount_luna, tx_hash, ts_ms),
        )
        self.conn.commit()

    def staker_rewards(self, validator, address, limit):
        rows, _ = self.staker_rewards_before(validator, address, limit, None)
        return rows

    def staker_rewards_before(self, validator, address, limit, before_block):
        """Latest `limit` credits, optionally strictly older than `before_block`.
        Returns (rows, has_more) where has_more is True when older rows exist."""
        if before_block is not None:
            rows = self.conn.execute(
                "SELECT * FROM staker_rewards WHERE staker_address=? AND block<? "
                "AND validator IN (?, '') ORDER BY block DESC LIMIT ?",
                (address, before_block, validator, limit),
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT * FROM staker_rewards WHERE staker_address=? "
                "AND validator IN (?, '') ORDER BY block DESC LIMIT ?",
                (address, validator, limit),
            ).fetchall()
        if not rows:
            return rows, False
        oldest = rows[-1]["block"]
        older = self.conn.execute(
            "SELECT 1 FROM staker_rewards WHERE staker_address=? AND block<? "
            "AND validator IN (?, '') LIMIT 1",
            (address, oldest, validator),
        ).fetchone()
        return rows, older is not None

    # ---- restake txs ----

    def upsert_restake(self, validator, block, to_addr, amount_luna, ts_ms, tx_hash, staker_address=""):
        self.conn.execute(
            "INSERT OR REPLACE INTO restake_txs "
            "(validator, block, to_addr, amount_luna, ts_ms, tx_hash, staker_address) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (validator, block, to_addr, amount_luna, ts_ms, tx_hash, staker_address),
        )
        self.conn.commit()

    def first_restake_after(self, validator, block):
        row = self.conn.execute(
            "SELECT * FROM restake_txs WHERE validator=? AND block>? "
            "ORDER BY block ASC LIMIT 1",
            (validator, block),
        ).fetchone()
        return row

    def next_restake_batch(self, validator, after_block, gap_blocks):
        """Return (last_block, rows) for the first complete restake batch strictly
        after after_block, or None when there are no restakes beyond it.

        A batch is a run of restakes where consecutive blocks differ by at most
        gap_blocks; a larger gap (a new distribution event or a pause) starts a
        new batch. last_block is the block of the batch's final tx, which becomes
        the cycle's closed_block.

        Rows are fetched through an indexed block-range window (block range
        grows by 2000 until a gap boundary or range end is proven) instead of
        loading every restake row above the cursor: during a 15k-cycle drain
        this query runs 2x per close, and an unbounded fetch scanned the
        whole remaining table (~0.4 s per close) each time."""
        LIMIT = 2000
        start = int(after_block) + 1
        while True:
            rows = self.conn.execute(
                "SELECT * FROM restake_txs WHERE validator=? AND block>=? "
                "AND block<? ORDER BY block ASC LIMIT ?",
                (validator, start, start + LIMIT, LIMIT),
            ).fetchall()
            if not rows:
                # 2026-10-06 close-stall fix: an empty window used to return
                # None, which run_cycle_close treats as "nothing to close"
                # and stops FOREVER when the cursor sits in a restake-silent
                # stretch longer than the window (the 12-day PENDING wedge at
                # cycle 3321: opened 62078649, first stored restake 62121732,
                # a 43k-block quiet stretch left by the old 200-tx ingest
                # gap). A silent stretch is not "no more restakes" - hop the
                # window forward and keep scanning (the indexed range scans
                # stay cheap; the loop exits at real end-of-table).
                nxt = self.conn.execute(
                    "SELECT MIN(block) FROM restake_txs WHERE validator=? "
                    "AND block>=?",
                    (validator, start + LIMIT),
                ).fetchone()
                if nxt is None or nxt[0] is None:
                    return None
                start = max(int(nxt[0]), start + LIMIT)
                continue
            batch = [rows[0]]
            last = int(rows[0]["block"])
            boundary_proven = False
            for row in rows[1:]:
                if int(row["block"]) - last > gap_blocks:
                    boundary_proven = True
                    break
                batch.append(row)
                last = int(row["block"])
            if boundary_proven:
                return last, batch
            if len(rows) < LIMIT or rows[-1]["block"] < start + LIMIT - 1:
                return last, batch
            # Window filled to its cap without a boundary: the batch may
            # continue past the window edge; expand and retry.
            start = int(rows[-1]["block"])

    def batch_end_proven(self, validator, last_block, gap_blocks):
        """True when stored data proves the restake batch ending at last_block is over.

        A payout burst can straddle consecutive blocks: on 2026-11-01 (cycle
        60722) the 1,456,770 luna reward at block 65690580 was paid out as 2
        txs at 65690630, 4 at 65690631 and 15 more at 65690632. The close then
        saw the 65690631 slice as the newest stored data, treated that partial
        batch as the batch end and left 15 stakers unpaid. The newest batch in
        the table is only complete when something lies beyond it: a restake or
        reward row past last_block + gap_blocks comes from the same
        newest-first reward-address tx list, so seeing it proves every older
        tx of the burst was in the same or an earlier fetch.
        """
        beyond = int(last_block) + int(gap_blocks)
        if self.conn.execute(
            "SELECT 1 FROM restake_txs WHERE validator=? AND block>? LIMIT 1",
            (validator, beyond),
        ).fetchone() is not None:
            return True
        return self.conn.execute(
            "SELECT 1 FROM rewards WHERE validator=? AND block>? LIMIT 1",
            (validator, beyond),
        ).fetchone() is not None

    def restakes_in_window(self, validator, start_block, end_block):
        """Restakes with start_block < block <= end_block (closing batch inclusive)."""
        rows = self.conn.execute(
            "SELECT * FROM restake_txs WHERE validator=? AND block>? AND block<=? "
            "ORDER BY block ASC",
            (validator, start_block, end_block),
        ).fetchall()
        return rows

    def restakes_for_staker(self, validator, start_block, end_block, staker):
        """Restakes in the window whose on-chain attribution names `staker`
        (via relatedAddresses at ingest). Empty string means the endpoint did
        not expose the mapping; the caller falls back to balance-delta math."""
        rows = self.conn.execute(
            "SELECT * FROM restake_txs WHERE validator=? AND block>? AND block<=? "
            "AND staker_address=? ORDER BY block ASC",
            (validator, start_block, end_block, staker),
        ).fetchall()
        return rows

    def max_restake_block(self, validator):
        row = self.conn.execute(
            "SELECT MAX(block) AS m FROM restake_txs WHERE validator=?",
            (validator,),
        ).fetchone()
        return int(row["m"]) if row and row["m"] is not None else 0

    def oldest_reward_or_restake_block(self, validator):
        """Oldest block across rewards + restake_txs: the walk-back floor for
        a cold-start ingest (everything at-or-after it is already stored)."""
        row = self.conn.execute(
            "SELECT MIN(b) AS m FROM ("
            "  SELECT MIN(block) AS b FROM rewards WHERE validator=?"
            "  UNION ALL"
            "  SELECT MIN(block) FROM restake_txs WHERE validator=?"
            ")",
            (validator, validator),
        ).fetchone()
        return int(row["m"]) if row and row["m"] is not None else None

    # ---- epoch stats ----

    def upsert_epoch_stats(self, validator, epoch, start_block, end_block,
                           micro_total, produced, reward_count, reward_sum_luna,
                           updated_at_ms):
        self.conn.execute(
            "INSERT OR REPLACE INTO epoch_stats "
            "(validator, epoch, start_block, end_block, micro_total, produced, "
            "reward_count, reward_sum_luna, updated_at_ms) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (validator, epoch, start_block, end_block, micro_total, produced,
             reward_count, reward_sum_luna, updated_at_ms),
        )
        self.conn.commit()

    def epoch_stats(self, validator, limit=20):
        rows = self.conn.execute(
            "SELECT * FROM epoch_stats WHERE validator=? "
            "ORDER BY epoch DESC LIMIT ?",
            (validator, limit),
        ).fetchall()
        return rows

    # ---- retention ----

    def downsample_staker_snapshots(self, older_than_ms, bucket_ms=3600000):
        """Keep the FIRST snapshot per (validator, address, bucket) for rows
        older than older_than_ms; delete the rest. Returns rows deleted.
        Opt-in (SNAPSHOT_RETENTION_DAYS): cycles older than the cutoff can
        then no longer be re-derived at minute precision."""
        cur = self.conn.execute(
            "DELETE FROM staker_snapshots WHERE fetched_at_ms < ? AND rowid NOT IN ("
            "  SELECT MIN(rowid) FROM staker_snapshots WHERE fetched_at_ms < ? "
            "  GROUP BY validator, address, fetched_at_ms / ?)",
            (older_than_ms, older_than_ms, bucket_ms),
        )
        self.conn.commit()
        return cur.rowcount

    # ---- misc ----

    def _now_ms(self):
        return int(time.time() * 1000)
