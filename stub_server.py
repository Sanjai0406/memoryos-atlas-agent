#!/usr/bin/env python3
"""Local MemoryOS stub — for developing this app without hitting the real API.

This is NOT MemoryOS. It is a small in-memory imitation of the endpoints this
app uses, so the client code paths (write, poll, retrieve, gate, correction)
can be exercised offline. Any log produced against this stub is marked
`stub` and must never be submitted as live evidence.

    python tools/stub_server.py            # http://127.0.0.1:18099
    MEMORYOS_API_URL=http://127.0.0.1:18099 python cli/verify.py
"""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

LOCK = threading.Lock()

# owner -> list of memory records
MEMORIES: dict[str, list[dict]] = {}
JOBS: dict[str, dict] = {}
ADDED_AT: dict[str, float] = {}

BULLET_RE = re.compile(r"bullet|bulleted|as a list|in a list", re.I)
PARA_RE = re.compile(r"short paragraph|paragraph|prose|full sentences|narrative", re.I)


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def classify(text: str) -> str | None:
    if BULLET_RE.search(text):
        return "bullets"
    if PARA_RE.search(text):
        return "paragraph"
    return None


def extract(owner: str, messages: list[dict]) -> dict:
    """Very small stand-in for extraction: only direct user turns count."""
    created = []
    buffered = 0
    for message in messages:
        if message.get("role") != "user":
            continue
        if message.get("source_kind") not in (None, "direct_user_input"):
            continue
        content = str(message.get("content", ""))
        layout = classify(content)
        if not layout:
            buffered += 1
            continue
        records = MEMORIES.setdefault(owner, [])
        for existing in records:
            if existing["layout"] and existing["layout"] != layout:
                existing["is_current"] = False
        record = {
            "id": str(uuid.uuid4()),
            "content": content,
            "category": "preference",
            "layout": layout,
            "importance_score": 8.0,
            "relevance_score": 0.94,
            "context_snippet": f"- {content}",
            "source_event_id": str(uuid.uuid4()),
            "provenance": {"service": "stub", "event_id": str(uuid.uuid4()), "observed_at": now()},
            "created_at": now(),
            "is_current": True,
        }
        records.append(record)
        created.append(record["id"])
    return {"created": created, "buffered": buffered}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # silence default logging
        pass

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("ApiKey "):
            self._send(401, {"error": {"code": "AUTH_401", "message": "missing ApiKey"}})
            return False
        return True

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        return json.loads(self.rfile.read(length) or b"{}")

    # ---------------------------------------------------------------- GET
    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if not self._auth():
            return
        if path.startswith("/v1/memories/jobs/"):
            job_id = path.rsplit("/", 1)[-1]
            job = JOBS.get(job_id)
            if not job:
                self._send(404, {"error": {"code": "JOB_404", "message": "unknown job"}})
                return
            with LOCK:
                if job["status"] == "queued" and time.time() - ADDED_AT[job_id] > 0.6:
                    job.update(status="completed")
            self._send(200, {"data": job, "request_id": str(uuid.uuid4()), "timestamp": now()})
            return
        self._send(404, {"error": {"code": "NOT_FOUND"}})

    # ---------------------------------------------------------------- POST
    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if not self._auth():
            return
        body = self._body()

        if path == "/v1/memories/add":
            owner = body.get("external_user_id")
            if not owner:
                self._send(400, {"error": {"code": "VALIDATION_400", "message": "external_user_id required"}})
                return
            with LOCK:
                result = extract(owner, body.get("messages") or [])
                job_id = str(uuid.uuid4())
                JOBS[job_id] = {
                    "job_id": job_id,
                    "status": "queued",
                    "memories_created": len(result["created"]),
                    "created_memory_ids": result["created"],
                    "pending_candidates_buffered": result["buffered"],
                    "pending_candidates_promoted": 0,
                    "attempts": 1,
                    "queue_name": "stub-extraction",
                    "error": None,
                    "error_summary": None,
                }
                ADDED_AT[job_id] = time.time()
            self._send(200, {
                "job_id": job_id,
                "status": "queued",
                "blocked_reason": None,
                "nothing_to_extract": False,
                "retry_after_seconds": None,
                "budget_remaining_pct": 0.97,
                "processing_eta_seconds": None,
                "processing_status": "normal",
                "request_id": str(uuid.uuid4()),
                "timestamp": now(),
            })
            return

        if path == "/v1/memories/retrieve":
            owner = body.get("external_user_id")
            query = str(body.get("query", ""))
            with LOCK:
                records = [r for r in MEMORIES.get(owner, []) if r.get("is_current")]
            items = []
            for record in records:
                if re.search(r"atlas|format|status|update|prefer", query, re.I) or True:
                    items.append({k: v for k, v in record.items() if k != "layout"})
            addition = "What you know about this user:\n" + "\n".join(
                f"- {r['content']}" for r in items
            ) if items else ""
            self._send(200, {
                "retrieval_id": str(uuid.uuid4()),
                "data": items,
                "cached": False,
                "system_prompt_addition": addition,
                "context_token_count": 24 if items else 0,
                "memories_from_hot_tier": 0,
                "clarification_question": None,
                "clarification": None,
                "source_reviews": [],
                "preference_reviews": [],
                "preference_decisions": [],
                "preference_scope_request": None,
                "memory_visibility": None,
                "quota_mode": "FULL",
                "is_degraded": False,
                "is_passthrough": False,
                "request_id": str(uuid.uuid4()),
                "timestamp": now(),
            })
            return

        self._send(404, {"error": {"code": "NOT_FOUND"}})


def main() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 18099), Handler)
    print("memoryos stub (NOT the real API) on http://127.0.0.1:18099")
    server.serve_forever()


if __name__ == "__main__":
    main()
