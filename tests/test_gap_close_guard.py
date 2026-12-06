"""Cycle close must wait while an ingest gap hides rows of the window.

Live case 2026-12-06: tracker DNS failed for 8 days. On recovery the head walk
stores only the newest pages and records a gap (floor = old watermark). The
restake-batch hop then found the first batch ABOVE the hole and would have
closed one cycle across the whole hole on partial data; the backfilled rows
would land inside an already-closed cycle and never be judged.
"""

import json
import unittest

from tests.fake_rpc import STAKER_A, STAKER_B, STAKER_C, VALIDATOR
from tests.test_split_batch_close import BASE, BAL, REWARD, Harness, split

GAP = 10


class GapCloseGuardTest(unittest.TestCase):
    def tearDown(self):
        self.h.db.close()

    def _batch(self, h, start, reward_block):
        h.reward(reward_block)
        pay = split(REWARD)
        for i, addr in enumerate(sorted(BAL)):
            h.pay(start + i, addr, pay[addr])
        return start + len(BAL) - 1

    def _set_gaps(self, h, gaps):
        h.db.set_meta("ingest_gaps", json.dumps(gaps))

    def test_open_gap_holds_close_then_backfill_closes_each_batch(self):
        h = self.h = Harness()
        # Pre-outage batch: stored up to the old watermark (floor).
        end1 = self._batch(h, BASE + 100, BASE + 95)
        floor = end1                       # last good poll saw up to here
        # Outage: batches at +200 and +300 are NOT stored yet. Head walk after
        # recovery stores the newest batch only and records the gap.
        end4 = self._batch(h, BASE + 400, BASE + 395)
        self._set_gaps(h, [{"cursor": "tx-head", "floor": floor}])
        h.reward(BASE + 500)               # proves end4 for later

        h.tick()
        # Batch 1 ends AT the floor: its proof range (end1, end1+GAP] lies in
        # the hole, so even batch 1 must wait. No giant cycle across the hole.
        self.assertEqual(h.closed(), [])
        self.assertEqual(h.pending()["opened_block"], BASE)

        # Backfill drains the hole and clears the gap.
        end2 = self._batch(h, BASE + 200, BASE + 195)
        end3 = self._batch(h, BASE + 300, BASE + 295)
        self._set_gaps(h, [])
        h.tick()

        cycles = h.closed()
        self.assertEqual([c["closed_block"] for c in cycles],
                         [end1, end2, end3, end4])
        self.assertTrue(all(c["status"] == "VERIFIED" for c in cycles))

    def test_gap_above_proven_batch_does_not_block(self):
        h = self.h = Harness()
        end1 = self._batch(h, BASE + 100, BASE + 95)
        end2 = self._batch(h, BASE + 200, BASE + 195)
        # Data complete up to end2 (floor), gap only above it.
        self._set_gaps(h, [{"cursor": "tx-x", "floor": end2}])
        h.tick()
        cycles = h.closed()
        # Batch 1 is proven inside complete data (end1 + GAP <= floor).
        self.assertEqual([c["closed_block"] for c in cycles], [end1])
        self.assertEqual(h.pending()["opened_block"], end1)

    def test_no_gaps_is_unchanged(self):
        h = self.h = Harness()
        end1 = self._batch(h, BASE + 100, BASE + 95)
        end2 = self._batch(h, BASE + 200, BASE + 195)
        self._set_gaps(h, [])
        h.tick()
        self.assertEqual([c["closed_block"] for c in h.closed()], [end1])
        self.assertEqual(h.pending()["opened_block"], end1)
        self.assertIsNotNone(end2)


if __name__ == "__main__":
    unittest.main()
