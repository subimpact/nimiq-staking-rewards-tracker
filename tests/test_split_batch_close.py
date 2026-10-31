"""Split-batch close: a payout burst that straddles consecutive blocks.

Live shape (2026-11-01, cycle 60722): reward 1,456,770 luna at block 65690580
paid out as 2 txs at 65690630, 4 at 65690631 and 15 at 65690632. The close ran
between the 65690631 and 65690632 data ingests, treated the newest stored
batch as complete, and left 15 stakers unpaid. A batch is now closed only when
its end is PROVEN by stored data beyond last_block + BATCH_GAP_BLOCKS.
"""

import os
import tempfile
import unittest

from tracker.config import Config, STAKING_CONTRACT_ADDR
from tracker.db import DB
from tracker.jobs import Jobs

from tests.fake_rpc import STAKER_A, STAKER_B, STAKER_C, VALIDATOR

# Balances picked so the live-sized reward splits into exact integer lunas.
BAL = {STAKER_A: 50000000000, STAKER_B: 30000000000, STAKER_C: 20000000000}
REWARD = 1456770                  # live cycle 60722 reward
BASE = 65690500                   # predecessor cycle's closed block
REWARD_BLOCK = 65690580
GAP = 10                          # BATCH_GAP_BLOCKS


def split(amount):
    total = sum(BAL.values())
    return {a: (b * amount) // total for a, b in BAL.items()}


class Harness:
    """Tracker DB + Jobs with an injectable clock, seeded like production:
    a predecessor cycle closed at BASE and one open balance snapshot per
    staker. Payout txs carry relatedAddresses (tx attribution mode)."""

    def __init__(self):
        self.dir = tempfile.mkdtemp()
        self.cfg = Config({
            "VALIDATOR_ADDR": VALIDATOR,
            "REWARD_ADDR": VALIDATOR,
            "DATA_DIR": self.dir,
        })
        self.db = DB(os.path.join(self.dir, "tracker.db"))
        self.ms = {"v": 1_800_000_000_000}

        def now_ms():
            self.ms["v"] += 1
            return self.ms["v"]

        self.jobs = Jobs(self.db, self.cfg, fetcher=object(), now_ms=now_ms)
        for addr, bal in BAL.items():
            self.db.upsert_staker_snapshot(VALIDATOR, addr, 1, bal, 0)
        # Known carry baseline: the predecessor closed with nothing carried.
        cid = self.db.create_cycle(VALIDATOR, BASE - 100, 1, sum(BAL.values()), 0)
        self.db.close_cycle(cid, BASE, 2, 0, 0, "VERIFIED", attribution="tx",
                            carry_luna=0, fee_carry_luna=0)
        self.seed_id = cid
        self.n = 0

    def reward(self, block, amount=REWARD):
        self.db.upsert_reward(VALIDATOR, block, amount, block * 1000,
                              "cb-%d" % block)

    def pay(self, block, staker, amount):
        self.n += 1
        self.db.upsert_restake(VALIDATOR, block, STAKING_CONTRACT_ADDR, amount,
                               block * 1000 + self.n, "tx-%d" % self.n, staker)

    def tick(self):
        if self.db.latest_pending_cycle(VALIDATOR) is None:
            self.jobs._open_pending_cycle()
        self.jobs.run_cycle_close()

    def closed(self):
        return [c for c in reversed(self.db.recent_cycles(VALIDATOR, 500))
                if c["status"] != "PENDING" and c["id"] != self.seed_id]

    def pending(self):
        return self.db.latest_pending_cycle(VALIDATOR)


class BatchEndProvenTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.db = DB(os.path.join(self.dir, "tracker.db"))
        self.last = 65690580

    def tearDown(self):
        self.db.close()

    def restake(self, block):
        self.db.upsert_restake(VALIDATOR, block, VALIDATOR, 1, block * 1000,
                               "r-%d" % block, STAKER_A)

    def reward(self, block):
        self.db.upsert_reward(VALIDATOR, block, 1, block * 1000, "w-%d" % block)

    def test_restake_beyond_gap_proves_end(self):
        self.restake(self.last + GAP + 1)
        self.assertTrue(self.db.batch_end_proven(VALIDATOR, self.last, GAP))

    def test_reward_beyond_gap_proves_end(self):
        self.reward(self.last + GAP + 1)
        self.assertTrue(self.db.batch_end_proven(VALIDATOR, self.last, GAP))

    def test_restake_exactly_at_gap_does_not_prove_end(self):
        self.restake(self.last + GAP)
        self.assertFalse(self.db.batch_end_proven(VALIDATOR, self.last, GAP))

    def test_reward_exactly_at_gap_does_not_prove_end(self):
        self.reward(self.last + GAP)
        self.assertFalse(self.db.batch_end_proven(VALIDATOR, self.last, GAP))

    def test_nothing_later_does_not_prove_end(self):
        self.restake(self.last)
        self.reward(self.last - 1)
        self.assertFalse(self.db.batch_end_proven(VALIDATOR, self.last, GAP))


class SplitBatchCloseTest(unittest.TestCase):
    def tearDown(self):
        self.h.db.close()

    def _live_shape(self):
        h = self.h = Harness()
        h.reward(REWARD_BLOCK)
        pay = split(REWARD)
        # 2026-11-01: pieces of A and B land at 65690630/31; C only at 65690632.
        h.pay(65690630, STAKER_A, pay[STAKER_A] // 2)
        h.pay(65690630, STAKER_A, pay[STAKER_A] - pay[STAKER_A] // 2)
        h.pay(65690631, STAKER_B, pay[STAKER_B])
        return h, pay

    def test_split_batch_waits_for_proof_then_closes_whole_burst(self):
        h, pay = self._live_shape()

        # Data ingested through 65690631 only: the burst may continue, so the
        # cycle must stay PENDING instead of closing a partial batch.
        h.tick()
        self.assertEqual(h.closed(), [])
        self.assertIsNotNone(h.pending())
        self.assertEqual(h.pending()["opened_block"], BASE)

        # The 15-staker tail lands at 65690632, still the newest data: no proof
        # yet, so it still must not close (this is the live failure mode).
        h.pay(65690632, STAKER_C, pay[STAKER_C])
        h.tick()
        self.assertEqual(h.closed(), [])
        self.assertIsNotNone(h.pending())

        # A later reward row proves the burst ended at 65690632.
        h.reward(65690700)
        h.tick()

        cycles = h.closed()
        self.assertEqual(len(cycles), 1)
        cycle = cycles[0]
        self.assertEqual(cycle["closed_block"], 65690632)
        self.assertEqual(cycle["status"], "VERIFIED")
        shares = {s["staker_address"]: s for s in h.db.cycle_shares(cycle["id"])}
        for addr in BAL:
            self.assertEqual(shares[addr]["actual_luna"], pay[addr])
            self.assertEqual(shares[addr]["expected_luna"], pay[addr])
            self.assertEqual(shares[addr]["ok"], 1)

        # No bogus 1-block successor cycle at the burst's last block.
        all_cycles = h.db.recent_cycles(VALIDATOR, 500)
        self.assertFalse(any(
            c["opened_block"] == 65690632 and c["status"] != "PENDING"
            for c in all_cycles
        ))
        self.assertEqual(h.pending()["opened_block"], 65690632)

    def test_backlog_drains_but_newest_unproven_batch_waits(self):
        h = self.h = Harness()
        pay = split(REWARD)
        starts = [BASE + 100, BASE + 200, BASE + 300]
        for n, start in enumerate(starts):
            h.reward(start - 5)
            for i, (addr, amount) in enumerate(sorted(pay.items())):
                h.pay(start + i, addr, amount)
        # Batches 1 and 2 are proven by the next batch's restakes; batch 3 is
        # the newest data and has no later row yet.
        h.tick()
        cycles = h.closed()
        self.assertEqual([c["closed_block"] for c in cycles],
                         [BASE + 102, BASE + 202])
        self.assertTrue(all(c["status"] == "VERIFIED" for c in cycles))
        self.assertIsNotNone(h.pending())
        self.assertEqual(h.pending()["opened_block"], BASE + 202)

        # One more reward beyond the gap proves batch 3's end and it drains.
        h.reward(BASE + 400)
        h.tick()
        cycles = h.closed()
        self.assertEqual([c["closed_block"] for c in cycles],
                         [BASE + 102, BASE + 202, BASE + 302])
        self.assertTrue(all(c["status"] == "VERIFIED" for c in cycles))
        self.assertEqual(h.pending()["opened_block"], BASE + 302)


if __name__ == "__main__":
    unittest.main()
