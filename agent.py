#!/usr/bin/env python3
"""Interactive CLI agent.

Every turn: retrieve for a stable owner -> run the visibility gate -> answer ->
then admit the completed turn for extraction. No chat transcript is kept
locally, so restarting this process is a genuine fresh session.

    pip install -r requirements.txt
    cp .env.example .env      # paste your key
    python cli/agent.py
    python cli/agent.py --question "Give me a status update on Project Atlas."
"""

from __future__ import annotations

import argparse
import os
import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import build_reply, load_env, memory_gate, require_env  # noqa: E402

from memoryos import Memory, MemoryOSError  # noqa: E402


def one_turn(memory: Memory, owner: str, conversation_id: str, question: str, capture: bool = True) -> None:
    print(f"\nuser > {question}")

    try:
        result = memory.get(
            query=question,
            external_user_id=owner,
            limit=10,
            format="bullets",
            context_max_tokens=500,
        )
    except MemoryOSError as exc:
        # Retrieval state is unknown: do not fall back to a stale local copy.
        print(
            "\nagent > I could not reach your memory service just now, so I am answering without "
            "stored context rather than guessing at your saved preference. Project Atlas is "
            "progressing, but I cannot confirm your preferred format. Please retry in a moment."
        )
        print(f"        [fallback: {type(exc).__name__}: {exc}]")
        return

    decision, reason = memory_gate(result)
    print(f"        [gate: {decision} - {reason}]")
    print(f"        [retrieval_id: {result.retrieval_id}]")

    reply = build_reply(result, question)
    print("\nagent >")
    for line in reply["text"].splitlines():
        print(f"  {line}")

    if reply.get("evidence"):
        for ev in reply["evidence"]:
            print(f"        [used {ev['id']}: {ev['content'][:90]}]")

    if result.clarification is not None:
        print("\n  [clarification required]")
        print(f"  {result.clarification.question}")
        for option in result.clarification.options or []:
            print(f"    {option.answer}. {option.label}")
        print(f"  answer it with: python cli/agent.py --answer-clarification {result.clarification.id} A")

    for review in result.source_reviews or []:
        print("\n  [source review]")
        print(f"  {review.question}")
        print(f"  actions: {', '.join(review.actions or [])}")
        print(f"  review_id={review.id}")

    # Capture after replying. Admission is fast; extraction is not awaited.
    if capture and not reply["withheld"]:
        turn_id = str(uuid.uuid4())
        try:
            admitted = memory.add(
                external_user_id=owner,
                conversation_id=conversation_id,
                idempotency_key=turn_id,
                messages=[
                    {
                        "role": "user",
                        "content": question,
                        "external_turn_id": f"{turn_id}-q",
                        "source_kind": "direct_user_input",
                    },
                    {
                        "role": "assistant",
                        "content": reply["text"],
                        "external_turn_id": f"{turn_id}-a",
                        "source_kind": "assistant_output",
                    },
                ],
                metadata={"source": "atlas-agent-cli"},
            )
            print(f"        [capture admitted: status={admitted.status} job_id={admitted.job_id}]")
        except MemoryOSError as exc:
            print(f"        [capture failed: {type(exc).__name__}: {exc}]")


def main() -> None:
    parser = argparse.ArgumentParser(description="Atlas Agent CLI (MemoryOS)")
    parser.add_argument("--question", "-q", help="ask one question and exit")
    parser.add_argument("--owner", default=None, help="external_user_id (defaults to MEMORYOS_TEST_OWNER)")
    parser.add_argument("--answer-clarification", nargs=2, metavar=("ID", "ANSWER"),
                        help="submit A/B/both/neither for a pending clarification")
    args = parser.parse_args()

    load_env()
    api_key = require_env("MEMORYOS_API_KEY")
    base_url = os.environ.get("MEMORYOS_API_URL", "https://api.memoryo.dev")
    owner = args.owner or os.environ.get("MEMORYOS_TEST_OWNER", "atlas_test_user_01")

    with Memory(api_key=api_key, base_url=base_url) as memory:
        if args.answer_clarification:
            clarification_id, answer = args.answer_clarification
            result = memory.answer_clarification(
                clarification_id, external_user_id=owner, answer=answer.upper()
            )
            print(f"resolved={result.resolved} resolution={result.resolution}")
            return

        print(f"atlas-agent  owner={owner}  api={base_url}")
        print("type a message, or 'exit'. no local transcript is kept.")

        if args.question:
            one_turn(memory, owner, f"cli-{uuid.uuid4()}", args.question)
            return

        conversation_id = f"cli-{uuid.uuid4()}"
        while True:
            try:
                question = input("\nuser > ").strip()
            except (EOFError, KeyboardInterrupt):
                print()
                break
            if not question:
                continue
            if question.lower() in {"exit", "quit"}:
                break
            one_turn(memory, owner, conversation_id, question)


if __name__ == "__main__":
    main()
