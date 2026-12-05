from __future__ import annotations

import sqlite3
import time

import pytest

from logerhub.spool import Spool, open_spool


def batch(batch_id: str, pad: str = "") -> dict:
    return {"t": "batch", "id": batch_id, "entries": [{"ts": "t", "level": "info", "msg": "m" + pad}]}


@pytest.fixture
def spool(tmp_path):
    s = open_spool(str(tmp_path))
    assert s is not None
    yield s
    s.close()


class TestDurability:
    def test_a_pushed_batch_survives_reopening_the_spool(self, tmp_path):
        first = open_spool(str(tmp_path))
        first.push(batch("b1"))
        first.close()

        second = open_spool(str(tmp_path))
        assert [b for _, b in second.claim(10)] == [batch("b1")]
        second.close()

    def test_claim_hands_a_batch_out_once_until_it_is_released(self, spool):
        spool.push(batch("b1"))
        assert len(spool.claim(10)) == 1
        # Still claimed: a second reader must not send it again.
        assert spool.claim(10) == []

    def test_release_makes_a_claimed_batch_claimable_again(self, spool):
        spool.push(batch("b1"))
        spool.claim(10)
        spool.release("b1")
        assert len(spool.claim(10)) == 1

    def test_ack_removes_it_for_good(self, spool):
        spool.push(batch("b1"))
        spool.claim(10)
        spool.ack("b1")
        spool.release("b1")  # releasing an acked batch is a no-op, not a resurrection
        assert spool.claim(10) == []
        assert spool.count() == 0

    def test_claims_are_returned_oldest_first(self, spool):
        for i in range(3):
            spool.push(batch(f"b{i}"))
        assert [b["id"] for _, b in spool.claim(10)] == ["b0", "b1", "b2"]

    def test_claim_respects_the_requested_count(self, spool):
        for i in range(5):
            spool.push(batch(f"b{i}"))
        assert len(spool.claim(2)) == 2

    def test_pushing_the_same_id_twice_does_not_duplicate_it(self, spool):
        # A retry that spools an already-spooled batch must not double-send it.
        spool.push(batch("b1"))
        spool.push(batch("b1"))
        assert spool.count() == 1

    def test_attempts_are_counted_per_claim(self, spool):
        spool.push(batch("b1"))
        spool.claim(1)
        spool.release("b1")
        spool.claim(1)
        assert spool.attempts("b1") == 2


class TestBounds:
    def test_oldest_batches_are_pruned_past_max_bytes_and_counted(self, tmp_path):
        s = open_spool(str(tmp_path), max_bytes=800)
        for i in range(10):
            s.push(batch(f"b{i}", pad="x" * 200))
        s.prune()
        ids = [b["id"] for _, b in s.claim(100)]
        assert ids, "pruning must not empty the spool"
        assert "b0" not in ids, "the oldest should go first"
        assert s.pruned_count() > 0
        s.close()

    def test_batches_older_than_max_age_are_pruned(self, tmp_path):
        s = open_spool(str(tmp_path), max_age_ms=1)
        s.push(batch("old"))
        time.sleep(0.01)
        assert s.prune() == 1
        assert s.claim(10) == []
        s.close()

    def test_pruned_count_resets_once_read(self, tmp_path):
        s = open_spool(str(tmp_path), max_age_ms=1)
        s.push(batch("old"))
        time.sleep(0.01)
        s.prune()
        assert s.pruned_count() > 0
        assert s.pruned_count() == 0, "the count rides one batch frame and then resets"
        s.close()

    def test_a_single_batch_is_never_pruned_to_nothing_by_the_byte_bound(self, tmp_path):
        # One batch larger than the whole budget is still the only thing we have.
        s = open_spool(str(tmp_path), max_bytes=10)
        s.push(batch("big", pad="x" * 5000))
        s.prune()
        assert s.count() == 1
        s.close()


class TestFailingSafely:
    def test_an_unwritable_directory_yields_no_spool_rather_than_an_exception(self, tmp_path):
        # A logger must start without a spool, not fail to start. Losing durability is bad;
        # refusing to log at all because /var/lib is read-only is worse.
        errors: list[Exception] = []
        target = tmp_path / "file-not-a-dir"
        target.write_text("i am a file")
        assert open_spool(str(target / "under-a-file"), on_error=errors.append) is None
        assert len(errors) == 1

    def test_a_corrupt_database_file_is_replaced_and_reported(self, tmp_path):
        (tmp_path / "spool.db").write_bytes(b"this is definitely not a sqlite file")
        errors: list[Exception] = []
        s = open_spool(str(tmp_path), on_error=errors.append)
        assert s is not None, "a corrupt spool is replaced, not fatal"
        assert len(errors) == 1
        s.push(batch("b1"))
        assert len(s.claim(1)) == 1
        s.close()

    def test_operations_after_close_do_not_raise(self, tmp_path):
        s = open_spool(str(tmp_path))
        s.close()
        s.push(batch("b1"))
        assert s.claim(1) == []
        assert s.count() == 0
        s.close()

    def test_close_is_idempotent(self, tmp_path):
        s = open_spool(str(tmp_path))
        s.close()
        s.close()

    def test_an_unreadable_row_is_dropped_rather_than_poisoning_every_claim(self, tmp_path):
        # Hand-written garbage in the body column: one bad row must not make the spool
        # unusable, because the whole point is to survive what crashed last time.
        s = open_spool(str(tmp_path))
        s.push(batch("good"))
        with sqlite3.connect(str(tmp_path / "spool.db")) as db:
            db.execute(
                "INSERT INTO spool (id, body, created_at, attempts) VALUES (?, ?, ?, 0)",
                ("bad", b"\xff\xfe not json", 1),
            )
        claimed = s.claim(10)
        assert [b["id"] for _, b in claimed] == ["good"]
        assert s.count() == 1, "the unreadable row is removed, not left to be retried forever"
        s.close()


class TestConcurrency:
    def test_two_threads_claiming_never_get_the_same_batch(self, tmp_path):
        import threading

        s = open_spool(str(tmp_path))
        for i in range(200):
            s.push(batch(f"b{i}"))
        seen: list[str] = []
        lock = threading.Lock()

        def drain():
            while True:
                got = s.claim(5)
                if not got:
                    return
                with lock:
                    seen.extend(b["id"] for _, b in got)

        threads = [threading.Thread(target=drain) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert len(seen) == len(set(seen)) == 200
        s.close()


class TestOnDiskPermissions:
    """The spool holds log bodies: messages, and the dims naming the customer and user.

    Redaction removes credentials on the way in and nothing else, so the file is still
    data someone chose to send to a private gateway. Writing it 0644 into /var/lib hands
    every local account a copy — which is not what a library that advertises careful
    handling should do by default.
    """

    def test_the_database_is_not_readable_by_other_users(self, tmp_path):
        import stat

        target = tmp_path / "spool-dir"
        s = open_spool(str(target))
        s.push(batch("b1"))
        s.close()
        mode = (target / "spool.db").stat().st_mode
        assert not mode & stat.S_IROTH, "world-readable"
        assert not mode & stat.S_IRGRP, "group-readable"

    def test_the_directory_is_not_listable_by_other_users(self, tmp_path):
        import stat

        target = tmp_path / "spool-dir"
        s = open_spool(str(target))
        s.close()
        mode = target.stat().st_mode
        assert not mode & (stat.S_IROTH | stat.S_IXOTH)
        assert not mode & (stat.S_IRGRP | stat.S_IXGRP)

    def test_an_existing_loose_directory_is_tightened(self, tmp_path):
        # Upgrading a client should fix a spool that was created wide open, not leave it.
        import stat

        target = tmp_path / "loose"
        target.mkdir(mode=0o755)
        s = open_spool(str(target))
        s.close()
        assert not target.stat().st_mode & stat.S_IROTH

    def test_the_file_is_created_private_not_fixed_afterwards(self, tmp_path, monkeypatch):
        """No window in which the spool is readable by anyone else.

        `sqlite3.connect` would create the file at the umask and a chmod a moment later
        leaves a race — and a descriptor opened inside that window stays usable after the
        mode changes, so the exposure outlives the window.

        Checked under a permissive umask, which is what makes it a test of the open mode
        rather than of the environment: with create-then-chmod the file would still end up
        0600, so a default umask proves nothing.
        """
        import os
        import stat

        previous = os.umask(0o000)
        try:
            target = tmp_path / "wide-umask"
            s = open_spool(str(target))
            try:
                mode = (target / "spool.db").stat().st_mode
                assert stat.S_IMODE(mode) == 0o600, oct(stat.S_IMODE(mode))
                assert stat.S_IMODE(target.stat().st_mode) == 0o700
            finally:
                s.close()
        finally:
            os.umask(previous)

    def test_the_wal_and_shm_are_private_too(self, tmp_path):
        # The WAL holds the most recent pages, which is to say the most recent log lines.
        import stat

        target = tmp_path / "wal-check"
        s = open_spool(str(target))
        try:
            s.push(batch("b1"))
            sidecars = [p for p in target.iterdir() if p.name.startswith("spool.db-")]
            assert sidecars, "expected a -wal while the connection is open"
            for p in sidecars:
                assert not p.stat().st_mode & (stat.S_IROTH | stat.S_IRGRP), p.name
        finally:
            s.close()

    def test_a_sidecar_left_loose_by_an_older_client_is_tightened(self, tmp_path):
        import stat

        target = tmp_path / "legacy"
        target.mkdir()
        (target / "spool.db").touch(mode=0o644)
        (target / "spool.db-wal").touch(mode=0o644)
        s = open_spool(str(target))
        try:
            for name in ("spool.db", "spool.db-wal"):
                assert not (target / name).stat().st_mode & stat.S_IROTH, name
        finally:
            s.close()
