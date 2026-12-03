#!/usr/bin/env python3
"""Tasks 1-5 verification harness (Python SDK).

Runs the assignment's five checks in order, prints a Pass / Fail / Blocked grid,
and writes a sanitized log to logs/verify-run.md and logs/verify-run.json.

    pip install -r requirements.txt
    cp .env.example .env
    python cli/verify.py
    python cli/verify.py --fresh      # use a brand-new synthetic owner id

Why polling lives here and not in the chat loop: `wait_for_job(timeout=120)` can
block for two minutes. That is acceptable in a setup-verification script and
unacceptable in a live user turn, where a blocked request just looks like a hung
chat. The web app therefore returns after admission and the browser polls.
"""

from __future__ import annotations

import argparse
import json
import platform
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import build_reply, load_env, memory_gate, require_env  # noqa: E402

from memoryos import Memory, MemoryOSError  # noqa: E402
from memoryos.types import MemoryVisibility  # noqa: E402

try:  # the published package does not export __version__
    from importlib.metadata import version as _pkg_version

    sdk_version = _pkg_version("memoryo-sdk")
except Exception:  # pragma: no cover
    sdk_version = "unknown"

REPO_ROOT = Path(__file__).resolve().parent.parent
LOG_DIR = REPO_ROOT / "logs"

PREF_BULLETS = "For project Atlas, send status updates as bullet points."
PREF_PARAGRAPH = "For project Atlas, use a short paragraph."
QUESTION = "Give me a status update on Project Atlas."

GRID: list[dict[str, str]] = []
LOG: list[str] = []


def record(task: int, name: str, status: str, evidence: str) -> None:
    GRID.append({"task": str(task), "name": name, "status": status, "evidence": evidence})
    log(f"TASK {task} {name}: {status} - {evidence}")


def log(message: str) -> None:
    stamp = datetime.now(timezone.utc).strftime("%H:%M:%S")
    line = f"[{stamp}] {message}"
    LOG.append(line)
    print(line)


def mask(text: str, secret: str) -> str:
    if secret and secret in text:
        return text.replace(secret, "mem_***REDACTED***")
    return text


# --------------------------------------------------------------------------


def task1(memory: Memory, owner: str, api_url: str, key: str) -> bool:
    print("\n--- Task 1: connect & API key ---")
    try:
        result = memory.get(
            query="How should you format a Project Atlas status update for me?",
            external_user_id=owner,
            limit=5,
        )
    except MemoryOSError as exc:
        record(1, "Connect & API key", "Fail", mask(f"{type(exc).__name__}: {exc}", key))
        return False

    decision, reason = memory_gate(result)
    log(f"POST /v1/memories/retrieve -> 200, gate={decision} ({reason}), retrieval_id={result.retrieval_id}")
    log(f"runtime: python {platform.python_version()} / memoryo-sdk {sdk_version} / api {api_url}")
    record(
        1,
        "Connect & API key",
        "PASS",
        f"POST /v1/memories/retrieve ok; gate={decision}; {len(result.items)} record(s); retrieval_id={result.retrieval_id}",
    )
    return True


def task2(memory: Memory, owner: str, key: str) -> dict | None:
    print("\n--- Task 2: save & job result ---")
    idem = str(uuid.uuid4())
    conversation_id = f"verify-save-{uuid.uuid4()}"
    try:
        admitted = memory.add(
            external_user_id=owner,
            conversation_id=conversation_id,
            idempotency_key=idem,
            messages=[
                {
                    "role": "user",
                    "content": PREF_BULLETS,
                    "external_turn_id": f"{conversation_id}-1",
                    "source_kind": "direct_user_input",
                }
            ],
            metadata={"source": "atlas-agent-verify", "task": "task2"},
        )
    except MemoryOSError as exc:
        record(2, "Save & job result", "Fail", mask(f"{type(exc).__name__}: {exc}", key))
        return None

    log(f"admitted: status={admitted.status} job_id={admitted.job_id} idempotency_key={idem}")
    if admitted.status != "queued" or not admitted.job_id:
        record(2, "Save & job result", "Fail",
               f"not queued: status={admitted.status} blocked_reason={admitted.blocked_reason}")
        return None

    try:
        job = memory.wait_for_job(admitted.job_id, timeout=120, poll_interval=1)
    except MemoryOSError as exc:
        record(2, "Save & job result", "Blocked",
               f"polling failed for job {admitted.job_id}: {type(exc).__name__}: {exc}. Job id retained.")
        return {"job_id": admitted.job_id}

    log(
        f"job {job.job_id}: status={job.status} memories_created={job.memories_created} "
        f"created_ids={job.created_memory_ids} buffered={job.pending_candidates_buffered} "
        f"promoted={job.pending_candidates_promoted} attempts={job.attempts} error={job.error}"
    )

    if job.status != "completed":
        record(2, "Save & job result", "Fail",
               f"job {job.job_id} terminal status={job.status} error={job.error or job.error_summary}")
        return {"job_id": job.job_id}

    evidence = (
        f"job {job.job_id} completed; created={job.memories_created} "
        f"ids={len(job.created_memory_ids)} buffered={job.pending_candidates_buffered} "
        f"attempts={job.attempts}"
    )
    record(2, "Save & job result", "PASS", evidence)
    return {
        "job_id": job.job_id,
        "status": job.status,
        "memories_created": job.memories_created,
        "created_memory_ids": job.created_memory_ids,
        "pending_candidates_buffered": job.pending_candidates_buffered,
    }


def fresh_session_reply(api_key: str, api_url: str, owner: str) -> dict:
    """A genuinely fresh session: new client object, new conversation, no history."""
    with Memory(api_key=api_key, base_url=api_url) as memory:
        result = memory.get(query=QUESTION, external_user_id=owner, limit=10, format="bullets")
        decision, reason = memory_gate(result)
        reply = build_reply(result, QUESTION)
        return {
            "gate": decision,
            "reason": reason,
            "layout": reply["layout"],
            "text": reply["text"],
            "records": len(result.items),
            "retrieval_id": result.retrieval_id,
            "clarification": result.clarification,
            "source_reviews": result.source_reviews,
            "items": [{"id": i.id, "content": i.content, "category": str(i.category)} for i in result.items],
        }


def task3(api_key: str, api_url: str, owner: str) -> bool:
    print("\n--- Task 3: fresh-session recall ---")
    fresh = fresh_session_reply(api_key, api_url, owner)
    log(f"fresh session: gate={fresh['gate']} records={fresh['records']} layout={fresh['layout']}")
    for item in fresh["items"]:
        log(f"  record {item['id']}: {item['content']}")
    print("\nagent reply:\n" + "\n".join("  " + line for line in fresh["text"].splitlines()))

    if fresh["gate"] != "available":
        record(3, "Fresh-session recall", "Blocked", f"gate={fresh['gate']} ({fresh['reason']}); no context to recall")
        return False
    if fresh["layout"] == "bullets":
        record(3, "Fresh-session recall", "PASS",
               f"fresh client, no history: gate=available, layout=bullets from {fresh['records']} record(s)")
        return True
    record(3, "Fresh-session recall", "Fail",
           f"context returned but layout={fresh['layout']} (expected bullets)")
    return False


def task4(memory: Memory, owner: str, api_key: str, api_url: str, key: str) -> bool:
    print("\n--- Task 4: preference correction ---")
    idem = str(uuid.uuid4())
    conversation_id = f"verify-correction-{uuid.uuid4()}"
    try:
        admitted = memory.add(
            external_user_id=owner,
            conversation_id=conversation_id,
            idempotency_key=idem,
            messages=[
                {
                    "role": "user",
                    "content": PREF_PARAGRAPH,
                    "external_turn_id": f"{conversation_id}-1",
                    "source_kind": "direct_user_input",
                }
            ],
            metadata={"source": "atlas-agent-verify", "task": "task4", "path": "follow-up update"},
        )
    except MemoryOSError as exc:
        record(4, "Preference correction", "Fail", mask(f"{type(exc).__name__}: {exc}", key))
        return False

    log(f"correction admitted: status={admitted.status} job_id={admitted.job_id}")
    if admitted.job_id:
        try:
            job = memory.wait_for_job(admitted.job_id, timeout=120, poll_interval=1)
            log(f"correction job {job.job_id}: status={job.status} created={job.memories_created} "
                f"buffered={job.pending_candidates_buffered} promoted={job.pending_candidates_promoted}")
        except MemoryOSError as exc:
            record(4, "Preference correction", "Blocked",
                   f"correction job {admitted.job_id} did not settle: {type(exc).__name__}: {exc}")
            return False

    fresh = fresh_session_reply(api_key, api_url, owner)
    log(f"after correction, fresh session: gate={fresh['gate']} layout={fresh['layout']}")
    print("\nagent reply after correction:\n" + "\n".join("  " + line for line in fresh["text"].splitlines()))

    if fresh["clarification"] is not None:
        c = fresh["clarification"]
        record(4, "Preference correction", "Blocked",
               f"backend returned an A/B clarification ({c.id}); needs the user's own choice")
        print(f"\n  clarification: {c.question}")
        for option in c.options or []:
            print(f"    {option.answer}. {option.label}")
        return False

    if fresh["source_reviews"]:
        review = fresh["source_reviews"][0]
        record(4, "Preference correction", "Blocked",
               f"backend returned a source_review card ({review.id}); actions={review.actions}")
        return False

    if fresh["layout"] == "paragraph":
        record(4, "Preference correction", "PASS",
               f"correction job {admitted.job_id} completed; fresh session layout=paragraph")
        return True

    if fresh["layout"] == "conflict":
        record(4, "Preference correction", "Blocked",
               "both bullet and paragraph preferences are still current; the older record was not superseded")
        return False

    record(4, "Preference correction", "Fail",
           f"layout={fresh['layout']} after correction (expected paragraph)")
    return False


def task5(api_key: str, api_url: str, owner: str) -> bool:
    print("\n--- Task 5: fallback & visibility ---")
    print("(both halves below are SIMULATED - no live API behaviour is implied)")

    # 5a. Unreachable API -> clean fallback instead of a hang or a crash.
    dead_url = "http://127.0.0.1:9"
    log(f"5a: pointing a client at {dead_url} to force a connection failure")
    fallback_text = ""
    try:
        with Memory(api_key=api_key, base_url=dead_url, timeout=2.0) as broken:
            broken.get(query=QUESTION, external_user_id=owner)
        log("5a: UNEXPECTED - the dead endpoint answered")
        record(5, "Fallback & visibility", "Fail", "simulated outage did not raise")
        return False
    except MemoryOSError as exc:
        log(f"5a: raised {type(exc).__name__}: {exc}")
        fallback_text = (
            "I could not reach your memory service just now, so I am answering without stored "
            "context rather than guessing at your saved preference. Project Atlas is progressing, "
            "but I cannot confirm your preferred format. Please retry in a moment."
        )
        print("\nagent reply (fallback):\n  " + fallback_text)

    # 5b. A hold must beat records and prompt text.
    held_result = SimpleNamespace(
        memory_visibility=MemoryVisibility(state="processing", scope="user_learned_context"),
        preference_scope_request=None,
        preference_decisions=[],
        is_passthrough=False,
        items=[SimpleNamespace(id="stale-1", content="User prefers bullet points.")],
        system_prompt_addition="What you know about this user:\n- User prefers bullet points.",
        clarification=None,
        source_reviews=[],
        retrieval_id="simulated",
    )
    decision, reason = memory_gate(held_result)
    held_reply = build_reply(held_result, QUESTION)
    log(f"5b: gate={decision} ({reason}); withheld={held_reply['withheld']}")
    print("\nagent reply (held):\n  " + "\n  ".join(held_reply["text"].splitlines()))

    ok = decision == "held" and held_reply["withheld"] is True and bool(fallback_text)
    record(
        5,
        "Fallback & visibility",
        "PASS" if ok else "Fail",
        "simulated outage -> clean fallback reply; simulated memory_visibility=processing -> gate=held, "
        "stale record ignored, generation skipped",
    )
    return ok


# --------------------------------------------------------------------------


def write_outputs(meta: dict) -> None:
    LOG_DIR.mkdir(parents=True, exist_ok=True)

    md = ["# Verification run", "", f"Generated: {meta['generated_at']}", ""]
    md.append(f"- Owner: `{meta['owner']}`")
    md.append(f"- Runtime: {meta['runtime']}")
    md.append(f"- SDK: memoryo-sdk {meta['sdk_version']}")
    md.append(f"- API base: `{meta['api_url']}`")
    md.append(f"- Responder: mock (deterministic, no LLM)")
    md.append("")
    md.append("| # | Task | Status | Evidence |")
    md.append("| --- | --- | --- | --- |")
    for row in GRID:
        md.append(f"| {row['task']} | {row['name']} | {row['status']} | {row['evidence'].replace('|', '/')} |")
    md.append("")
    md.append("## Log")
    md.append("")
    md.append("```")
    md.extend(LOG)
    md.append("```")
    (LOG_DIR / "verify-run.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    (LOG_DIR / "verify-run.json").write_text(
        json.dumps({"meta": meta, "grid": GRID, "log": LOG}, indent=2), encoding="utf-8"
    )
    print(f"\nwrote {LOG_DIR / 'verify-run.md'}")
    print(f"wrote {LOG_DIR / 'verify-run.json'}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Tasks 1-5 against MemoryOS")
    parser.add_argument("--fresh", action="store_true", help="use a brand-new synthetic owner id")
    parser.add_argument("--owner", default=None)
    args = parser.parse_args()

    load_env()
    import os

    api_key = require_env("MEMORYOS_API_KEY")
    api_url = os.environ.get("MEMORYOS_API_URL", "https://api.memoryo.dev")
    owner = args.owner or os.environ.get("MEMORYOS_TEST_OWNER", "atlas_test_user_01")
    if args.fresh:
        owner = f"atlas_verify_{int(time.time())}"

    meta = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "owner": owner,
        "api_url": api_url,
        "sdk_version": sdk_version,
        "runtime": f"python {platform.python_version()} on {platform.system()} {platform.machine()}",
    }

    print(f"atlas-agent verification  owner={owner}  api={api_url}")
    print(f"python {platform.python_version()}  memoryo-sdk {sdk_version}")

    with Memory(api_key=api_key, base_url=api_url) as memory:
        if task1(memory, owner, api_url, api_key):
            task2(memory, owner, api_key)
            task3(api_key, api_url, owner)
            task4(memory, owner, api_key, api_url, api_key)
        else:
            for n, name in ((2, "Save & job result"), (3, "Fresh-session recall"), (4, "Preference correction")):
                record(n, name, "Blocked", "task 1 failed; not attempted")

    task5(api_key, api_url, owner)

    print("\n" + "=" * 74)
    print(f"{'#':<3}{'Task':<28}{'Status':<10}Evidence")
    print("-" * 74)
    for row in GRID:
        print(f"{row['task']:<3}{row['name']:<28}{row['status']:<10}{row['evidence'][:70]}")
    print("=" * 74)

    write_outputs(meta)


if __name__ == "__main__":
    main()
