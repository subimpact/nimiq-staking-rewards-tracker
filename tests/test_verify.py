"""End-to-end tests for the verify (G2) job against a fake RPC server.

Covers a fully VERIFIED cycle with 3 stakers, a MISMATCH cycle, the integer-luna
expected-share math, dust floor, rounding tolerance, the insufficient-snapshot
PENDING guard, and the unaccounted-restake-value consistency check.

Credit attribution is Option A: a staker's actual credit is the active-balance
delta between the snapshot at/before the window opened and the first snapshot
strictly after the window opened.
"""

import os
import tempfile
import unittest

from tracker.config import Config
from tracker.db import DB
from tracker.jobs import Jobs

from tests.fake_rpc import (
    FakeServer,
    STAKER_A,
    STAKER_B,
    STAKER_C,
    STAKER_D,
    VALIDATOR,
    coinbase_tx,
    spread_staking_txs,
    staking_tx,
    staker_row,
)

TOTAL_LUNA = 100000000      # 1000 NIM total validator stake
RESERVE = 100000            # RESERVE_LUNA default (wallet floor, NOT subtracted)
COINBASE_AMOUNT = 2000000   # 20 NIM block reward
MIN_SHARE = 500             # MIN_SHARE_LUNA default
DUST_TOLERANCE = 500        # DUST_TOLERANCE_LUNA default
AVAILABLE = COINBASE_AMOUNT  # full coinbase sum; no reserve carve

# Expected shares for open balances A=40M, B=30M, C=30M.
EXP_A = (40000000 * AVAILABLE) // TOTAL_LUNA  # 800000
EXP_B = (30000000 * AVAILABLE) // TOTAL_LUNA  # 600000
EXP_C = (30000000 * AVAILABLE) // TOTAL_LUNA  # 600000


def build_config(fake):
    environ = {
        "RPC_URL": fake.url(),
        "STAKERS_URL_TEMPLATE": fake.url() + "/api/stakers/{address}",
        "VALIDATORS_URL_TEMPLATE": fake.url() + "/api/validators",
        "VALIDATOR_ADDR": VALIDATOR,
        "REWARD_ADDR": VALIDATOR,
        "MIN_TRIGGER_LUNA": "2000",
        "MIN_SHARE_LUNA": str(MIN_SHARE),
        "RESERVE_LUNA": str(RESERVE),
        "DATA_DIR": fake.data_dir,
        "PORT": "8649",
    }
    return Config(environ)


def base_env():
    fake = FakeServer()
    fake.set_validator(TOTAL_LUNA, 3)
    cfg = build_config(fake)
    db = DB(os.path.join(fake.data_dir, "tracker.db"))
    # Monotonic clock: each timestamp is strictly increasing, so the
    # strict-after snapshot lookup can never miss due to same-ms writes.
    counter = {"ms": 1_700_000_000_000}

    def now_ms():
        counter["ms"] += 1
        return counter["ms"]

    jobs = Jobs(db, cfg, fetcher=_FakeFetcher(cfg, fake), now_ms=now_ms)
    return fake, db, cfg, jobs


class _FakeFetcher:
    """Wires Jobs to the FakeServer's handlers without real networking."""

    def __init__(self, cfg, fake):
        self.cfg = cfg
        self.fake = fake

    def get_transactions(self, address, stop_before_block=None):
        return self.fake.txs(address)

    def get_stakers(self):
        return self.fake.stakers_payload_now()

    def get_validators(self):
        return self.fake.validators_payload_now()


def run_pass(jobs):
    jobs.run_snapshot()
    jobs.run_ingest()
    jobs.run_cycle_close()
    jobs.run_verify()


def run_two_pass(jobs):
    """Pass 1 snapshots the open balances + earns a coinbase; pass 2 snapshots
    the close balances + adds the closing restake batch."""
    run_pass(jobs)
    run_pass(jobs)


def stage_open_close(fake, open_rows, close_rows):
    fake.set_staged_stakers([open_rows, close_rows])


def closed_cycle(db):
    return [c for c in db.recent_cycles(VALIDATOR, 10)
            if c["status"] != "PENDING"]


PROOF_BLOCK = 10000


def proof_reward(block=PROOF_BLOCK):
    """A stored reward well past a fixture's closing batch. Its presence is
    what proves the batch has ended (see DB.batch_end_proven); without it the
    newest batch in the table could still be continuing in the next block."""
    return coinbase_tx(block, 1, "proof-%d" % block)


def closing_restakes(amounts):
    """Closing restake batch: all AddStake txs to the staking contract, plus a
    later reward row that proves the batch's end."""
    return [staking_tx(100, v, "tx-%d" % i) for i, v in enumerate(amounts)] + [
        proof_reward()
    ]


def closing_restakes_attributed(amounts, stakers):
    """Closing batch whose txs carry relatedAddresses naming each credited
    staker, exactly like the production explorer RPC response. The trailing
    reward row proves the batch's end."""
    return [
        staking_tx(100, v, "tx-%d" % i, staker=stakers[i])
        for i, v in enumerate(amounts)
    ] + [proof_reward()]


class VerifyTest(unittest.TestCase):
    def test_verified_cycle_three_stakers(self):
        fake, db, cfg, jobs = base_env()
        try:
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A, EXP_B, EXP_C]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            self.assertEqual(len(cycles), 1)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "VERIFIED")
            self.assertEqual(cycle["available_luna"], AVAILABLE)

            shares = db.cycle_shares(cycle["id"])
            self.assertEqual(len(shares), 3)
            by_addr = {s["staker_address"]: s for s in shares}

            self.assertEqual(by_addr[STAKER_A]["expected_luna"], EXP_A)
            self.assertEqual(by_addr[STAKER_A]["actual_luna"], EXP_A)
            self.assertEqual(by_addr[STAKER_A]["ok"], 1)
            self.assertEqual(by_addr[STAKER_B]["actual_luna"], EXP_B)
            self.assertEqual(by_addr[STAKER_B]["ok"], 1)
            self.assertEqual(by_addr[STAKER_C]["actual_luna"], EXP_C)
            self.assertEqual(by_addr[STAKER_C]["ok"], 1)
            self.assertEqual(sum(s["expected_luna"] for s in shares), AVAILABLE)

            # G1 ledger populated for verified stakers, credited with the
            # closing batch's last tx hash.
            boundary = db.next_restake_batch(VALIDATOR, 0, cfg.batch_gap_blocks)
            batch_hash = boundary[1][-1]["tx_hash"]
            for addr in (STAKER_A, STAKER_B, STAKER_C):
                rewards = db.staker_rewards(VALIDATOR, addr, 50)
                self.assertEqual(len(rewards), 1)
                self.assertEqual(rewards[0]["tx_hash"], batch_hash)
                self.assertEqual(rewards[0]["block"], cycle["closed_block"])
        finally:
            db.close()
            fake.close()

    def test_attributed_cycle_per_staker_tx_hashes(self):
        """When the explorer names each credited staker in relatedAddresses,
        every share and ledger row carries that staker's OWN AddStake tx hash,
        not the shared boundary hash."""
        fake, db, cfg, jobs = base_env()
        try:
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes_attributed(
                    [EXP_A, EXP_B, EXP_C], [STAKER_A, STAKER_B, STAKER_C]
                ),
            ])
            run_two_pass(jobs)

            cycle = closed_cycle(db)[0]
            self.assertEqual(cycle["status"], "VERIFIED")

            # restake_txs carries the on-chain attribution.
            rows = db.restakes_in_window(VALIDATOR, 0, cycle["closed_block"])
            self.assertEqual(
                {r["staker_address"] for r in rows},
                {STAKER_A, STAKER_B, STAKER_C},
            )
            by_addr = {r["staker_address"]: r for r in rows}
            self.assertEqual(by_addr[STAKER_A]["tx_hash"], "tx-0")
            self.assertEqual(by_addr[STAKER_C]["tx_hash"], "tx-2")

            # Shares carry the staker's own hash (distinct across stakers).
            shares = db.cycle_shares(cycle["id"])
            share_by_addr = {s["staker_address"]: s for s in shares}
            hashes = {s["tx_hash"] for s in shares}
            self.assertEqual(len(hashes), 3)  # no shared boundary stand-in
            self.assertEqual(share_by_addr[STAKER_A]["tx_hash"], "tx-0")
            self.assertEqual(share_by_addr[STAKER_B]["tx_hash"], "tx-1")
            self.assertEqual(share_by_addr[STAKER_C]["tx_hash"], "tx-2")

            # Ledger rows too, and still one credit per staker.
            for addr, expected_hash in (
                (STAKER_A, "tx-0"), (STAKER_B, "tx-1"), (STAKER_C, "tx-2"),
            ):
                rewards = db.staker_rewards(VALIDATOR, addr, 50)
                self.assertEqual(len(rewards), 1)
                self.assertEqual(rewards[0]["tx_hash"], expected_hash)

            # Re-verification must NOT duplicate the credit.
            jobs.run_verify()
            jobs.run_verify()
            for addr in (STAKER_A, STAKER_B, STAKER_C):
                self.assertEqual(len(db.staker_rewards(VALIDATOR, addr, 50)), 1)
        finally:
            db.close()
            fake.close()

    def test_mismatch_cycle(self):
        fake, db, cfg, jobs = base_env()
        try:
            # C's close balance exceeds expected by 5000 -> ok=False.
            c_close = 30000000 + EXP_C + 5000
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, c_close),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A, EXP_B, EXP_C + 5000]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "MISMATCH")

            by_addr = {s["staker_address"]: s
                       for s in db.cycle_shares(cycle["id"])}
            self.assertEqual(by_addr[STAKER_A]["ok"], 1)
            self.assertEqual(by_addr[STAKER_B]["ok"], 1)
            self.assertEqual(by_addr[STAKER_C]["ok"], 0)
            self.assertEqual(by_addr[STAKER_C]["actual_luna"], EXP_C + 5000)
            self.assertIn("credit exceeds expected share",
                          by_addr[STAKER_C]["reason"])

            # Mismatched staker must NOT be credited to the G1 ledger.
            self.assertEqual(len(db.staker_rewards(VALIDATOR, STAKER_C, 50)), 0)
            self.assertEqual(len(db.staker_rewards(VALIDATOR, STAKER_A, 50)), 1)
        finally:
            db.close()
            fake.close()

    def test_expected_math_is_floor_integer(self):
        fake, db, cfg, jobs = base_env()
        try:
            # Balance that produces a fractional expected share to prove floor.
            fake.set_validator(100000000, 2)
            expected_a = (99999999 * AVAILABLE) // 100000000
            expected_b = (1 * AVAILABLE) // 100000000
            self.assertEqual(expected_a, 1999999)
            self.assertEqual(expected_b, 0)

            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 99999999),
                    staker_row(STAKER_B, 1),
                ],
                [
                    staker_row(STAKER_A, 99999999 + expected_a),
                    staker_row(STAKER_B, 1 + expected_b),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([expected_a, expected_b]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            by_addr = {s["staker_address"]: s
                       for s in db.cycle_shares(cycle["id"])}
            self.assertEqual(by_addr[STAKER_A]["expected_luna"], expected_a)
            # B's expected (0) is below MIN_SHARE and actual is 0 -> dust ok.
            self.assertEqual(by_addr[STAKER_B]["expected_luna"], 0)
            self.assertEqual(by_addr[STAKER_B]["actual_luna"], 0)
            self.assertEqual(by_addr[STAKER_B]["ok"], 1)
            self.assertEqual(cycle["status"], "VERIFIED")
        finally:
            db.close()
            fake.close()

    def test_rounding_tolerance_plus_minus_one(self):
        fake, db, cfg, jobs = base_env()
        try:
            # actual == expected +- 1 is still OK (rounding tolerance).
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A + 1),
                    staker_row(STAKER_B, 30000000 + EXP_B - 1),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A + 1, EXP_B - 1, EXP_C]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "VERIFIED")
            shares = db.cycle_shares(cycle["id"])
            self.assertTrue(all(s["ok"] == 1 for s in shares))
        finally:
            db.close()
            fake.close()

    def test_insufficient_snapshots_stays_pending(self):
        fake, db, cfg, jobs = base_env()
        try:
            # Only open balances staged: no snapshot strictly after the window
            # opened -> the cycle must remain PENDING.
            fake.set_staged_stakers([
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                ],
            ])
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A, EXP_B]),
            ])
            run_two_pass(jobs)

            cycles = db.recent_cycles(VALIDATOR, 10)
            self.assertTrue(cycles)
            self.assertEqual(len(closed_cycle(db)), 0)
            self.assertTrue(all(c["status"] == "PENDING" for c in cycles))
        finally:
            db.close()
            fake.close()

    def test_unaccounted_restake_value(self):
        fake, db, cfg, jobs = base_env()
        try:
            # All stakers match expected, but the on-chain restake value exceeds
            # the attributed deltas by > 1 luna -> MISMATCH via drift.
            extra = 10000
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A, EXP_B, EXP_C, extra]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "MISMATCH")
            # Per-staker all ok; the drift surfaces on the shares' reason.
            shares = db.cycle_shares(cycle["id"])
            self.assertTrue(all(s["ok"] == 1 for s in shares))
            # M1: the 10,000-luna overpay sits inside CARRY_DUST_LUNA, so
            # only the drift reason fires (the old per-window skim check also
            # fired here).
            self.assertTrue(all(
                s["reason"] == "unaccounted restake value (possible timing drift)"
                for s in shares
            ))
        finally:
            db.close()
            fake.close()

    def test_pure_drift_without_skim(self):
        # When drift fires but batch sum matches coinbase rewards, only drift reason is recorded.
        fake, db, cfg, jobs = base_env()
        try:
            s_a = EXP_A
            s_b = EXP_B
            s_c = EXP_C - 100
            extra = 100
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + s_a),
                    staker_row(STAKER_B, 30000000 + s_b),
                    staker_row(STAKER_C, 30000000 + s_c),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([s_a, s_b, s_c, extra]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "MISMATCH")
            shares = {s["staker_address"]: s for s in db.cycle_shares(cycle["id"])}
            # M1: C (100 luna short) carries its own underpayment reason; the
            # others carry the cycle-level drift reason.
            self.assertEqual(
                shares[STAKER_C]["reason"], "paid less than stake share of this payout"
            )
            for addr in (STAKER_A, STAKER_B):
                self.assertEqual(
                    shares[addr]["reason"],
                    "unaccounted restake value (possible timing drift)",
                )
        finally:
            db.close()
            fake.close()


    def test_skim_detected(self):
        # The bot distributes only 1,700,000 of a 2,000,000 coinbase, but the
        # batch deltas match that batch proportionally (all stakers internally
        # consistent). Guard 4a (drift) passes; guard 4b (the carried balance)
        # fires -> MISMATCH with the skim reason on every share. M1: with the
        # default limit one short window is carry, so this single-window test
        # runs the strict limit (0 batches); see tests/test_carry.py.
        fake, db, cfg, jobs = base_env()
        cfg.carry_max_batches = 0
        try:
            skim_batch_total = 1700000
            s_a = (40000000 * skim_batch_total) // TOTAL_LUNA
            s_b = (30000000 * skim_batch_total) // TOTAL_LUNA
            s_c = (30000000 * skim_batch_total) // TOTAL_LUNA
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + s_a),
                    staker_row(STAKER_B, 30000000 + s_b),
                    staker_row(STAKER_C, 30000000 + s_c),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([s_a, s_b, s_c]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "MISMATCH")
            shares = db.cycle_shares(cycle["id"])
            self.assertTrue(all(
                s["reason"]
                == "rewards withheld: undistributed balance above 0 batch(es) of income (possible skim)"
                for s in shares
            ))
        finally:
            db.close()
            fake.close()

    def test_drift_and_skim_both_detected(self):
        # When both drift (internal sum discrepancy) and skim (batch sum far
        # from coinbase) fire, shares get the combined reason. Strict carry
        # limit: single-window skim test (M1).
        fake, db, cfg, jobs = base_env()
        cfg.carry_max_batches = 0
        try:
            skim_batch_total = 1700000
            s_a = (40000000 * skim_batch_total) // TOTAL_LUNA
            s_b = (30000000 * skim_batch_total) // TOTAL_LUNA
            s_c = (30000000 * skim_batch_total) // TOTAL_LUNA
            extra = 50000  # extra restake with no staker delta -> drift
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + s_a),
                    staker_row(STAKER_B, 30000000 + s_b),
                    staker_row(STAKER_C, 30000000 + s_c),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([s_a, s_b, s_c, extra]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "MISMATCH")
            shares = db.cycle_shares(cycle["id"])
            expected_reason = (
                "unaccounted restake value (possible timing drift); "
                "rewards withheld: undistributed balance above 0 batch(es) of income (possible skim)"
            )
            self.assertTrue(all(s["reason"] == expected_reason for s in shares))
        finally:
            db.close()
            fake.close()

    def test_dust_carry_ok(self):
        # The batch carries 33 lunas of dust beyond the coinbase (2,000,000 +
        # 33 = 2,000,033), well inside DUST_TOLERANCE_LUNA (500). A/B/C get
        # exactly their expected share of the coinbase, and the 33 lunas of
        # swept dust goes to a new mid-cycle staker that lands in unaccounted.
        # Guard 4a (internal) and 4b (honesty vs the coinbase) both pass and no
        # staker over-credits -> VERIFIED.
        fake, db, cfg, jobs = base_env()
        try:
            dust = 33
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                    staker_row(STAKER_D, dust),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                closing_restakes([EXP_A, EXP_B, EXP_C, dust]),
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "VERIFIED")
            shares = db.cycle_shares(cycle["id"])
            self.assertTrue(all(s["ok"] == 1 for s in shares))
        finally:
            db.close()
            fake.close()

    def test_batch_aware_close_verified(self):
        # Regression for the ImpactZero cycle-60 bug. The bot sends a burst of
        # AddStake txs (blocks 100, 101, 102) inside one distribution event. The
        # old code closed on the FIRST restake (block 100), capturing a partial
        # batch -> deltas exceed expected + unaccounted -> false MISMATCH and an
        # empty G1 ledger. Batch-aware close must end at block 102.
        fake, db, cfg, jobs = base_env()
        try:
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                spread_staking_txs([EXP_A, EXP_B, EXP_C], 100, gap=1)
                + [proof_reward()],
            ])
            run_two_pass(jobs)

            cycles = closed_cycle(db)
            cycle = cycles[0]
            self.assertEqual(cycle["status"], "VERIFIED")
            # The batch ends at block 102 (last of the 3-tx burst), not 100.
            self.assertEqual(cycle["closed_block"], 102)

            shares = db.cycle_shares(cycle["id"])
            by_addr = {s["staker_address"]: s for s in shares}
            self.assertEqual(by_addr[STAKER_A]["actual_luna"], EXP_A)
            self.assertEqual(by_addr[STAKER_B]["actual_luna"], EXP_B)
            self.assertEqual(by_addr[STAKER_C]["actual_luna"], EXP_C)
            self.assertTrue(all(s["ok"] == 1 for s in shares))

            # The batch's LAST tx hash (block 102) stands in for the credits.
            boundary = db.next_restake_batch(VALIDATOR, 0, cfg.batch_gap_blocks)
            last_hash = boundary[1][-1]["tx_hash"]
            self.assertIn("102", last_hash)
            for addr in (STAKER_A, STAKER_B, STAKER_C):
                rewards = db.staker_rewards(VALIDATOR, addr, 50)
                self.assertEqual(len(rewards), 1)
                self.assertEqual(rewards[0]["tx_hash"], last_hash)
                self.assertEqual(rewards[0]["block"], 102)
        finally:
            db.close()
            fake.close()

    def test_skipped_zero_income_short_window(self):
        # Regression for the ImpactZero 739/740 MISMATCH pair. Sequence:
        # pass 1 opens a cycle; pass 2 closes it cleanly (coinbase + full burst
        # inside the window) AND ingests the first tx of the NEXT burst at block
        # 113, so _open_pending_cycle anchors the next cycle at 113; pass 3
        # ingests the burst's remaining tx at 114 -> the new window (113, 114]
        # is 1 block long and contains payouts but no coinbase (a coinbase
        # lands every 60 blocks, and the anchor landed mid-burst). available ==
        # 0 makes expected == 0 for every staker, so Guard 5 used to MISMATCH
        # every paid staker as "possible external top-up". There is nothing to
        # verify in such a slice: close SKIPPED, clear shares, credit nothing.
        fake, db, cfg, jobs = base_env()
        try:
            # Clock alignment for the bounded close-side lookups (2026-10-06):
            # fixture tx timestamps ride the block*1000 scale, so the staged
            # snapshots must interleave between them too (production's tx
            # timestamps and snapshot wall ms ARE the same clock; the base
            # counter starts at unix-epoch scale, far past these tx ts).
            # Schedule: pass-1 snapshot, pass-1 cycle-open fallback anchor
            # (both consumed in pass 1: snapshot first, then the opener),
            # pass-2 snapshot after the burst (102) but before the split tx
            # at 113, pass-3 after tx-114; a reservoir keeps later calls
            # strictly increasing.
            sched = [90_000, 95_000, 108_000, 118_000]
            state = {"i": 0}

            def scripted_ms():
                if state["i"] < len(sched):
                    v = sched[state["i"]]
                    state["i"] += 1
                    return v
                v = sched[-1] + (state["i"] - len(sched) + 1) * 1000
                state["i"] += 1
                return v

            jobs._now_ms = scripted_ms
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            fake.set_staged_txs([
                # pass 1: nothing yet
                [],
                # pass 2: coinbase funding cycle 1 + its closing burst
                # (100-102, > 10 blocks before the split tx at 113 so the batch
                # detector keeps them separate)
                [
                    coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0"),
                    *spread_staking_txs([EXP_A, EXP_B, EXP_C], 100, gap=1),
                    staking_tx(113, 1000, "tx-113"),
                    proof_reward(),
                ],
                # pass 3: the rest of the split burst lands the NEXT ingest
                # round, after the cycle anchor already moved to 113
                [staking_tx(114, 500000, "tx-114")],
            ])
            fake.set_staged_stakers([
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            ])
            run_two_pass(jobs)
            run_pass(jobs)

            cycles = closed_cycle(db)
            # Catch-up close. M1: the 1,000-luna piece at 113 is within the
            # carry dust allowance, so it is a normal window that waits for
            # its close snapshot; when tx-114 lands it joins the same batch
            # and the whole split burst (102, 114] closes as ONE sub-60-block
            # slice. The carried balance (0) cannot fund its 501,000 luna, so
            # it is SKIPPED (pre-M1: two SKIPPED slices).
            self.assertEqual(len(cycles), 2)
            skipped, funded = cycles[0], cycles[1]
            self.assertEqual(skipped["status"], "SKIPPED")
            # A coinbase cannot fit inside a sub-60-block slice.
            self.assertEqual(skipped["available_luna"], 0)
            self.assertLess(
                skipped["closed_block"] - skipped["opened_block"], 60
            )
            self.assertEqual(skipped["closed_block"], 114)
            self.assertEqual(funded["status"], "VERIFIED")
            self.assertEqual(funded["available_luna"], AVAILABLE)
            self.assertEqual(funded["closed_block"], 102)

            # No per-staker verdicts and no G1 credits for the skipped slice;
            # the funded cycle credited normally at its closing block.
            self.assertEqual(db.cycle_shares(skipped["id"]), [])
            for addr in (STAKER_A, STAKER_B, STAKER_C):
                rewards = db.staker_rewards(VALIDATOR, addr, 50)
                self.assertEqual(len(rewards), 1)
                self.assertEqual(rewards[0]["block"], 102)
        finally:
            db.close()
            fake.close()

    def test_no_income_full_window_still_mismatch(self):
        # A window >= 60 blocks with payouts but no coinbase is NOT a boundary
        # artifact: the operator paid out money with no earnings in a full
        # window. That must remain MISMATCH, never SKIPPED. M1: the verdict
        # needs a known carry baseline, so a predecessor cycle that closed
        # with nothing carried is seeded first (without one, the first-ever
        # cycle only establishes the baseline: see tests/test_carry.py).
        fake, db, cfg, jobs = base_env()
        seed = db.create_cycle(VALIDATOR, -100, 1, TOTAL_LUNA, 0)
        db.close_cycle(seed, -50, 2, 0, 0, "VERIFIED", attribution="tx",
                       carry_luna=0, fee_carry_luna=0)
        try:
            stage_open_close(
                fake,
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                [
                    staker_row(STAKER_A, 40000000 + EXP_A),
                    staker_row(STAKER_B, 30000000 + EXP_B),
                    staker_row(STAKER_C, 30000000 + EXP_C),
                ],
            )
            # Pass 1 opens the cycle with nothing; pass 2 brings a closing
            # burst at 100-102 with NO coinbase anywhere in the window.
            fake.set_staged_txs([
                [],
                spread_staking_txs([EXP_A, EXP_B, EXP_C], 100, gap=1)
                + [proof_reward()],
            ])
            run_two_pass(jobs)

            cycles = [c for c in closed_cycle(db) if c["id"] != seed]
            self.assertEqual(len(cycles), 1)
            self.assertEqual(cycles[0]["status"], "MISMATCH")
            self.assertIn("payout exceeds rewards earned plus carried balance",
                          db.cycle_shares(cycles[0]["id"])[0]["reason"])
            self.assertEqual(cycles[0]["available_luna"], 0)
            self.assertGreaterEqual(
                cycles[0]["closed_block"] - cycles[0]["opened_block"], 60
            )
        finally:
            db.close()
            fake.close()

    def test_batch_gap_splits_batches(self):
        # Two bursts separated by more than BATCH_GAP_BLOCKS form two separate
        # cycles, each closing on its own batch end.
        fake, db, cfg, jobs = base_env()
        try:
            # Cycle 1: open base balances, close with batch ending at block 102.
            # Cycle 2: opened on cycle 1's close, paid from a second burst
            # (blocks 200-202) well past the 10-block gap.
            close1_a = 40000000 + EXP_A
            close1_b = 30000000 + EXP_B
            close1_c = 30000000 + EXP_C
            total2 = close1_a + close1_b + close1_c  # validator total grew
            # Cycle 2 expected shares are recomputed from the grown balances and
            # the grown validator total.
            exp2_a = (close1_a * AVAILABLE) // total2
            exp2_b = (close1_b * AVAILABLE) // total2
            exp2_c = (close1_c * AVAILABLE) // total2
            fake.set_staged_stakers([
                # snapshot 1: cycle 1 open
                [
                    staker_row(STAKER_A, 40000000),
                    staker_row(STAKER_B, 30000000),
                    staker_row(STAKER_C, 30000000),
                ],
                # snapshot 2: cycle 1 close == cycle 2 open
                [
                    staker_row(STAKER_A, close1_a),
                    staker_row(STAKER_B, close1_b),
                    staker_row(STAKER_C, close1_c),
                ],
                # snapshot 3: cycle 2 close (strictly after cycle 2 opened)
                [
                    staker_row(STAKER_A, close1_a + exp2_a),
                    staker_row(STAKER_B, close1_b + exp2_b),
                    staker_row(STAKER_C, close1_c + exp2_c),
                ],
            ])
            fake.set_staged_txs([
                [coinbase_tx(50, COINBASE_AMOUNT, "tx-cb-0")],
                # first distribution event (closes cycle 1 at block 102). The
                # proof reward at 400 lies beyond cycle 1's gap AND beyond
                # cycle 2's close (202), so it never enters a window's income.
                spread_staking_txs([EXP_A, EXP_B, EXP_C], 100, gap=1)
                + [proof_reward(400)],
                # second distribution event: new coinbase + a fresh burst far
                # past the 10-block gap (closes cycle 2 at block 202)
                [coinbase_tx(150, COINBASE_AMOUNT, "tx-cb-1")]
                + spread_staking_txs([exp2_a, exp2_b, exp2_c], 200, gap=1)
                + [proof_reward()],
            ])
            fake.set_staged_validators([
                {"data": [{"total": TOTAL_LUNA, "numStakers": 3}]},
                {"data": [{"total": total2, "numStakers": 3}]},
                {"data": [{"total": total2, "numStakers": 3}]},
            ])
            # Pass 1 opens cycle 1; pass 2 closes it with the first burst and
            # opens cycle 2; pass 3 closes cycle 2 with the second burst.
            run_pass(jobs)
            run_pass(jobs)
            run_pass(jobs)

            cycles = closed_cycle(db)
            self.assertEqual(len(cycles), 2)
            # Oldest first.
            c1, c2 = cycles[::-1]
            self.assertEqual(c1["closed_block"], 102)
            self.assertEqual(c2["closed_block"], 202)
            self.assertEqual(c1["status"], "VERIFIED")
            self.assertEqual(c2["status"], "VERIFIED")

            # Each cycle attributed its own full batch.
            c1_by = {s["staker_address"]: s for s in db.cycle_shares(c1["id"])}
            c2_by = {s["staker_address"]: s for s in db.cycle_shares(c2["id"])}
            self.assertEqual(c1_by[STAKER_A]["actual_luna"], EXP_A)
            self.assertEqual(c1_by[STAKER_B]["actual_luna"], EXP_B)
            self.assertEqual(c1_by[STAKER_C]["actual_luna"], EXP_C)
            self.assertEqual(c2_by[STAKER_A]["actual_luna"], exp2_a)
            self.assertEqual(c2_by[STAKER_B]["actual_luna"], exp2_b)
            self.assertEqual(c2_by[STAKER_C]["actual_luna"], exp2_c)
        finally:
            db.close()
            fake.close()


if __name__ == "__main__":
    unittest.main()
