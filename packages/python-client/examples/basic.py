"""The worker-fleet shape: one global client, a handle per job.

    DEBUG=6 LOGERHUB_URL=ws://127.0.0.1:8080/v1/stream LOGERHUB_KEY=lgb_… \
        python examples/basic.py
"""

from __future__ import annotations

import os
import time

import logerhub

logerhub.init(
    url=os.environ["LOGERHUB_URL"],
    api_key=os.environ["LOGERHUB_KEY"],
    service=os.environ.get("LOGERHUB_SERVICE", "ota-sync"),
    env=os.environ.get("LOGERHUB_ENV", "dev"),
    spool="/tmp/logerhub-example-spool",
    # No `console` argument: DEBUG decides. DEBUG=6 for info and higher on the terminal.
)

# Not part of any job, and correctly carries no task id.
logerhub.get().info("Init synronizer")


def upload_availability(property_id: int) -> None:
    """A component with no logger parameter, which is the point of the global."""
    logerhub.get().info(f"Upload Availability for Property = {property_id}")


for work_item_id, param in [(10462855, 3557898), (10464854, 3558697)]:
    job = logerhub.task(work_item_id)
    started = time.monotonic()
    job.info(f"Starting work item {work_item_id}", meta={"logger": "SLMWebsiteProcessor", "param": param})
    try:
        upload_availability(1016)
        result = 0
    except Exception:
        job.exception("Upload Availability failed", meta={"logger": "SLMWebsiteCommunicator"})
        result = 1

    job.info(
        f"Finished Task {work_item_id} with result {result}",
        meta={
            "logger": "SystaskObject",
            "task": {
                "ok": result == 0,
                "result": result,
                "duration_ms": (time.monotonic() - started) * 1000,
                # Finished this run, due again in five minutes.
                "reschedule_s": 300,
            },
        },
    )

logerhub.close()
