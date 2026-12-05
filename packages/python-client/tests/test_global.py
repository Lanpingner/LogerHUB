from __future__ import annotations

import json
import time

import pytest

import logerhub
from stub_gateway import StubGateway


def until(predicate, timeout: float = 5.0, what: str = "condition") -> None:
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


@pytest.fixture
def gateway():
    gw = StubGateway()
    gw.start()
    gw.auto_ack(True)
    yield gw
    logerhub.close(timeout=2)
    gw.close()


def configure(gw: StubGateway, **kw):
    return logerhub.init(
        url=gw.url, api_key="k", service="ota-sync", env="prod",
        instance=False, register_atexit=False, on_error=lambda e: None, **kw,
    )


def entries(gw: StubGateway, n: int = 1):
    until(lambda: len(gw.entries()) >= n, what=f"{n} entries")
    return gw.entries()


class TestTheGlobal:
    def test_init_returns_the_logger_and_get_returns_the_same_one(self, gateway):
        created = configure(gateway)
        assert logerhub.get() is created

    def test_a_component_that_was_never_handed_a_logger_can_log(self, gateway):
        # The whole reason the global exists: a worker's id is known at the top of a loop
        # and the lines come from functions several calls down.
        configure(gateway)

        def deep_in_some_component() -> None:
            logerhub.get().info("Upload Availability for Property = 1016")

        deep_in_some_component()
        assert entries(gateway)[0]["msg"].startswith("Upload Availability")

    def test_init_twice_keeps_the_first_logger_and_reports(self, gateway):
        # Closing a live logger out from under whatever already holds it would drop the
        # lines in its queue, so the second call is the one that loses.
        errors: list[Exception] = []
        first = logerhub.init(
            url=gateway.url, api_key="k", service="ota-sync", env="prod",
            instance=False, register_atexit=False, on_error=errors.append,
        )
        second = configure(gateway)
        assert second is first
        assert any("twice" in str(e) for e in errors)

    def test_replace_swaps_the_logger(self, gateway):
        first = configure(gateway)
        second = configure(gateway, replace=True)
        assert second is not first
        assert logerhub.get() is second

    def test_close_forgets_it_so_a_later_init_is_clean(self, gateway):
        configure(gateway)
        logerhub.close(timeout=2)
        again = configure(gateway)
        assert logerhub.get() is again

    def test_close_without_init_does_nothing(self):
        logerhub.close(timeout=1)


class TestBeforeInit:
    def test_logging_before_init_neither_raises_nor_goes_quiet(self, capsys):
        # Raising would take a worker down at its first log line for a startup mistake;
        # discarding silently is the failure this client exists to avoid. So: discard,
        # and say so once.
        logerhub.close(timeout=1)
        logerhub.logger._UNCONFIGURED._reported = False
        logerhub.logger._UNCONFIGURED._discarded = 0

        logerhub.get().info("into the void")
        logerhub.task(123).warning("also the void")
        logerhub.get().child(dims={"a": "b"}).error("still the void")

        assert logerhub.logger._UNCONFIGURED.discarded == 3
        err = capsys.readouterr().err
        assert err.count("[logerhub]") == 1, "said once, not once per line"
        assert "logerhub.init(" in err

    def test_flush_and_close_before_init_are_safe(self):
        logerhub.close(timeout=1)
        assert logerhub.get().flush(timeout=0.1) is True
        logerhub.get().close()


class TestTheJobHandle:
    def test_every_line_from_a_job_carries_the_task_id(self, gateway):
        configure(gateway)
        job = logerhub.task(10462855)
        job.info("Starting work item", meta={"param": 3557898})
        job.warning("3 rows skipped")
        for entry in entries(gateway, 2):
            assert entry["dims"]["task_id"] == "10462855"

    def test_the_id_is_stringified_so_an_int_work_item_works(self, gateway):
        configure(gateway)
        logerhub.task(10462855).info("x")
        assert entries(gateway)[0]["dims"]["task_id"] == "10462855"

    def test_job_is_the_same_function_as_task(self, gateway):
        assert logerhub.job is logerhub.task

    def test_extra_dims_ride_along(self, gateway):
        configure(gateway)
        logerhub.task("w-1", company_id="acme").info("x")
        assert entries(gateway)[0]["dims"] == {"task_id": "w-1", "company_id": "acme"}

    def test_a_job_handle_is_an_ordinary_child_logger(self, gateway):
        # Not a new type: the outcome is still declared with meta.task, which the job
        # writes itself because only the job knows it.
        configure(gateway)
        job = logerhub.task("w-1")
        assert isinstance(job, logerhub.Logger)
        job.info("Finished Task w-1 with result 0", meta={"task": {"ok": True, "result": 0}})
        entry = entries(gateway)[0]
        assert entry["meta"]["task"] == {"ok": True, "result": 0}
        assert entry["dims"]["task_id"] == "w-1"

    def test_a_job_can_have_its_own_children(self, gateway):
        configure(gateway)
        logerhub.task("w-1").child(dims={"step": "upload"}).info("x")
        assert entries(gateway)[0]["dims"] == {"task_id": "w-1", "step": "upload"}

    def test_the_method_form_works_without_the_global(self, gateway):
        log = logerhub.create_logger(
            url=gateway.url, api_key="k", service="s", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        try:
            log.task("w-9").info("x")
            assert entries(gateway)[0]["dims"]["task_id"] == "w-9"
        finally:
            log.close(timeout=2)

    def test_redaction_still_applies_through_the_global(self, gateway):
        configure(gateway)
        logerhub.task("w-1").info("x", meta={"api_key": "sekret"})
        assert "sekret" not in json.dumps(gateway.batches)


class TestTheWorkerShape:
    def test_a_loop_of_jobs_produces_one_group_each(self, gateway):
        # What the fleet actually does: pull a work item, log through it from several
        # components, finish it, take the next one.
        configure(gateway)
        logerhub.get().info("Init synronizer")
        for work_item, result in [(10462855, 0), (10464854, 1)]:
            job = logerhub.task(work_item)
            job.info(f"Starting work item {work_item}", meta={"logger": "SLMWebsiteProcessor"})
            job.info("Upload Availability", meta={"logger": "SLMWebsiteCommunicator"})
            job.info(
                f"Finished Task {work_item} with result {result}",
                meta={"logger": "SystaskObject", "task": {"ok": result == 0, "result": result}},
            )
        assert logerhub.get().flush(timeout=5) is True

        rows = gateway.entries()
        # The init line belongs to no job, which is correct: it is not part of one.
        assert [e for e in rows if "dims" not in e or "task_id" not in e.get("dims", {})][0]["msg"] == (
            "Init synronizer"
        )
        for work_item, ok in [("10462855", True), ("10464854", False)]:
            lines = [e for e in rows if e.get("dims", {}).get("task_id") == work_item]
            assert len(lines) == 3
            finish = [e for e in lines if "task" in e.get("meta", {})][0]
            assert finish["meta"]["task"]["ok"] is ok


class TestTheDocumentedContextvarPattern:
    """The README tells people to bridge the task id with a contextvar of their own.

    A documented pattern that quietly stops working is worse than no documentation, so the
    sketch in the README is exercised here rather than asserted in prose. If `get()` or
    `task()` ever change shape, this fails.
    """

    def test_a_component_below_the_loop_logs_into_the_job(self, gateway):
        import contextvars

        configure(gateway)
        current_job = contextvars.ContextVar("current_job", default=None)

        def log_here():
            return current_job.get() or logerhub.get()

        def upload_availability(property_id: int) -> None:
            # No logger parameter, and no idea a job exists.
            log_here().info(f"Upload Availability for Property = {property_id}")

        token = current_job.set(logerhub.task(10462855))
        try:
            upload_availability(1016)
        finally:
            current_job.reset(token)

        # And outside the job, the same helper falls back to the global.
        log_here().info("Loop target 3 2")

        rows = entries(gateway, 2)
        by_msg = {e["msg"]: e for e in rows}
        assert by_msg["Upload Availability for Property = 1016"]["dims"]["task_id"] == "10462855"
        assert "task_id" not in by_msg["Loop target 3 2"].get("dims", {})

    def test_the_context_is_per_thread(self, gateway):
        # The property that makes a contextvar the right tool rather than a module global:
        # two workers running jobs at once must not stamp each other's id.
        import contextvars
        import threading

        configure(gateway)
        current_job = contextvars.ContextVar("current_job", default=None)

        def worker(work_item: str) -> None:
            # Set inside the worker function, which is the documented catch: context does
            # not cross into a pool's threads on its own.
            current_job.set(logerhub.task(work_item))
            (current_job.get() or logerhub.get()).info(f"line from {work_item}")

        threads = [threading.Thread(target=worker, args=(f"w-{i}",)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert logerhub.get().flush(timeout=5) is True

        for entry in gateway.entries():
            work_item = entry["msg"].removeprefix("line from ")
            assert entry["dims"]["task_id"] == work_item, "a thread stamped another thread's job"
