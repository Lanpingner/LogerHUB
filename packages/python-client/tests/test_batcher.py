from __future__ import annotations

import threading

from logerhub.batcher import Batcher


def entry(n: int) -> dict:
    return {"ts": "t", "level": "info", "msg": f"m{n}"}


def cut_entries(b: Batcher) -> list[dict]:
    frame = b.cut()
    return [] if frame is None else frame["entries"]


class TestCutting:
    def test_cut_returns_none_when_the_queue_is_empty(self):
        assert Batcher().cut() is None

    def test_cut_returns_at_most_max_entries_and_leaves_the_rest(self):
        b = Batcher(max_entries=3)
        for i in range(5):
            b.add(entry(i))
        assert [e["msg"] for e in cut_entries(b)] == ["m0", "m1", "m2"]
        assert [e["msg"] for e in cut_entries(b)] == ["m3", "m4"]
        assert b.cut() is None

    def test_each_cut_gets_a_distinct_id(self):
        b = Batcher()
        b.add(entry(0))
        first = b.cut()["id"]
        b.add(entry(1))
        assert b.cut()["id"] != first

    def test_entries_come_out_in_the_order_they_went_in(self):
        b = Batcher(max_entries=100)
        for i in range(50):
            b.add(entry(i))
        assert [e["msg"] for e in cut_entries(b)] == [f"m{i}" for i in range(50)]

    def test_pending_reports_what_is_still_queued(self):
        b = Batcher(max_entries=2)
        for i in range(5):
            b.add(entry(i))
        assert b.pending() == 5
        b.cut()
        assert b.pending() == 3


class TestTheGatewaysLimits:
    def test_set_limits_lowers_the_cut_size(self):
        b = Batcher(max_entries=100)
        b.set_limits(10)
        for i in range(100):
            b.add(entry(i))
        assert len(cut_entries(b)) == 10

    def test_set_limits_never_raises_the_cut_size_above_the_configured_one(self):
        # The gateway's hello may ask for smaller batches; it may not be used to make
        # them bigger than this process was configured to send.
        b = Batcher(max_entries=5)
        b.set_limits(1000)
        for i in range(100):
            b.add(entry(i))
        assert len(cut_entries(b)) == 5

    def test_a_nonsense_limit_is_ignored(self):
        b = Batcher(max_entries=5)
        for bad in (0, -1, None, "ten", float("nan")):
            b.set_limits(bad)
        for i in range(10):
            b.add(entry(i))
        assert len(cut_entries(b)) == 5


class TestTheQueueBound:
    def test_the_queue_drops_oldest_past_max_queue_and_counts_the_drops(self):
        # Oldest first: under sustained pressure the newest lines are the ones that
        # describe what is happening now.
        b = Batcher(max_entries=100, max_queue=3)
        for i in range(5):
            b.add(entry(i))
        assert b.pending() == 3
        assert [e["msg"] for e in cut_entries(b)] == ["m2", "m3", "m4"]

    def test_dropped_since_last_rides_the_next_batch_and_then_resets(self):
        b = Batcher(max_entries=100, max_queue=2)
        for i in range(5):
            b.add(entry(i))
        frame = b.cut()
        assert frame["droppedSinceLast"] == 3
        b.add(entry(99))
        assert "droppedSinceLast" not in b.cut()

    def test_a_batch_omits_the_counter_when_nothing_was_dropped(self):
        b = Batcher()
        b.add(entry(0))
        assert "droppedSinceLast" not in b.cut()

    def test_dropped_since_last_survives_until_a_batch_actually_leaves(self):
        # Losing the count because no batch was cut would make the loss invisible, which
        # is the one thing dropping is not allowed to be.
        b = Batcher(max_entries=100, max_queue=1)
        for i in range(5):
            b.add(entry(i))
        assert b.dropped_since_last() == 4
        assert b.dropped_since_last() == 4, "reading it must not consume it"
        assert b.cut()["droppedSinceLast"] == 4


class TestWakingTheSender:
    def test_on_cut_fires_once_the_queue_reaches_the_cut_size(self):
        woken: list[int] = []
        b = Batcher(max_entries=3, on_cut=lambda: woken.append(1))
        for i in range(3):
            b.add(entry(i))
        assert woken == [1]

    def test_on_cut_does_not_fire_below_the_cut_size(self):
        woken: list[int] = []
        b = Batcher(max_entries=10, on_cut=lambda: woken.append(1))
        b.add(entry(0))
        assert woken == []

    def test_a_throwing_on_cut_costs_the_wakeup_and_not_the_entry(self):
        def boom() -> None:
            raise RuntimeError("no")

        b = Batcher(max_entries=1, on_cut=boom)
        b.add(entry(0))  # must not raise
        assert b.pending() == 1


class TestThreadSafety:
    def test_adding_from_several_threads_loses_no_entry(self):
        # The queue is the one structure the caller's threads and the sender both touch.
        b = Batcher(max_entries=10_000, max_queue=100_000)
        per_thread = 500
        threads = [
            threading.Thread(target=lambda n=n: [b.add(entry(n * per_thread + i)) for i in range(per_thread)])
            for n in range(8)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert b.pending() == 8 * per_thread

        seen: set[str] = set()
        while (frame := b.cut()) is not None:
            seen.update(e["msg"] for e in frame["entries"])
        assert len(seen) == 8 * per_thread

    def test_cutting_while_adding_never_duplicates_or_loses_an_entry(self):
        b = Batcher(max_entries=7, max_queue=100_000)
        total = 2000
        collected: list[str] = []
        done = threading.Event()

        def produce():
            for i in range(total):
                b.add(entry(i))
            done.set()

        def consume():
            while not done.is_set() or b.pending():
                frame = b.cut()
                if frame is not None:
                    collected.extend(e["msg"] for e in frame["entries"])

        producer, consumer = threading.Thread(target=produce), threading.Thread(target=consume)
        producer.start()
        consumer.start()
        producer.join()
        consumer.join()
        assert len(collected) == len(set(collected)) == total
