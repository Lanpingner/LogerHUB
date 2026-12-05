"""Minimal end-to-end usage. Run against a gateway you can reach:

    LOGERHUB_URL=ws://127.0.0.1:8080/v1/stream LOGERHUB_KEY=lgb_… python examples/basic.py
"""

from __future__ import annotations

import logging
import os

from logerhub import LogerHubHandler, create_logger

log = create_logger(
    url=os.environ["LOGERHUB_URL"],
    api_key=os.environ["LOGERHUB_KEY"],
    service=os.environ.get("LOGERHUB_SERVICE", "example"),
    env=os.environ.get("LOGERHUB_ENV", "dev"),
    dims={"region": "eu-west"},
    spool="/tmp/logerhub-example-spool",
    console=True,
)

# The native API, where dims and meta are first-class.
log.info("service started", meta={"version": "0.1.0"})

# One job's worth of lines, grouped by a task id. Any dimension works; `task_id` is the
# one the console offers a click for.
job = log.child(dims={"task_id": "nightly-import"})
job.info("import started", meta={"source": "s3://bucket/feed.csv"})
job.warning("3 rows skipped", meta={"reason": "missing customer id"})
job.info("import finished", meta={"rows": 10_412, "seconds": 38.2})

# Or through `logging`, with no call site rewritten.
logging.getLogger().addHandler(LogerHubHandler(log))
logging.getLogger("billing").info("charged %s cents", 1200, extra={"task_id": "nightly-import"})

try:
    raise ValueError("the invoice total went negative")
except ValueError:
    logging.getLogger("billing").exception("could not charge")

log.close()
