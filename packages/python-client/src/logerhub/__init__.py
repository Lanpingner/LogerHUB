"""Stream structured logs to a LogerHUB gateway.

    from logerhub import create_logger

    log = create_logger(url="wss://logs.example.com/v1/stream", api_key="lgb_live_…",
                        service="billing", env="prod")
    log.info("charge captured", dims={"company_id": "acme"}, meta={"amount_cents": 1200})
"""

from __future__ import annotations

from .console import print_line
from .handler import LogerHubHandler
from .logger import Logger, close, create_logger, get, init, job, task
from .protocol import KINDS, LEVELS, wire_level

__all__ = [
    "KINDS",
    "LEVELS",
    "LogerHubHandler",
    "Logger",
    "close",
    "create_logger",
    "get",
    "init",
    "job",
    "print_line",
    "task",
    "wire_level",
]
__version__ = "0.1.0"
