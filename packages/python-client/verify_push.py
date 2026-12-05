"""Pushed through the real gateway by verify.mjs. Prints nothing on success."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "src"))
from logerhub import create_logger  # noqa: E402

log = create_logger(
    url=os.environ["LOGERHUB_URL"],
    api_key=os.environ["LOGERHUB_KEY"],
    service="public-api",
    env="prod",
    instance="py-verify-1",
    on_error=lambda e: print(f"[python-client!] {type(e).__name__}: {e}", file=sys.stderr),
)
log.info("python plain line")
log.child(dims={"company_id": "acme", "task_id": "py-task-1"}).info("python task line one")
log.child(dims={"company_id": "acme", "task_id": "py-task-1"}).warning("python task line two")
log.error("python secret line", meta={"api_key": "python_sekret", "url": "https://h/cb?code=python_LEAK"})

if not log.flush(timeout=10):
    print("python client could not flush", file=sys.stderr)
    sys.exit(1)
log.close(timeout=5)
