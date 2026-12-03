"""Shared helpers for the Atlas Agent CLI.

Kept deliberately small: environment loading, the visibility gate, and a
deterministic responder. The gate is the interesting part — it mirrors the
decision order in the Visibility & Fallback docs, and it runs BEFORE any
generation happens.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent

# --------------------------------------------------------------------------
# Synthetic project facts the responder renders. Nothing here comes from
# MemoryOS; only the *format* decision does.
# --------------------------------------------------------------------------

ATLAS_FACTS = [
    "Billing pipeline migration is 80% complete (12 of 15 services cut over).",
    "Remaining work: invoice backfill and the cutover rehearsal.",
    "Cutover window: 12 December, 02:00-04:00 IST.",
    "Open blockers: webhook retry storm on the payments service, staging credential rotation.",
]

ATLAS_PARAGRAPH = (
    "Project Atlas is on track: the billing pipeline migration is 80% complete with 12 of 15 "
    "services already cut over. What is left is the invoice backfill and a cutover rehearsal, "
    "ahead of the 12 December window (02:00-04:00 IST). Two blockers are open - a webhook retry "
    "storm on the payments service and a pending staging credential rotation."
)

BULLET_PATTERN = ("bullet", "bulleted", "as a list", "in a list")
PARAGRAPH_PATTERN = ("short paragraph", "paragraph", "prose", "full sentences", "narrative")


def load_env(path: Path | None = None) -> None:
    """Load a .env file without pulling in a dependency."""
    env_path = path or (REPO_ROOT / ".env")
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


def require_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(
            f"Missing {name}. Copy .env.example to .env and fill it in "
            f"(or export it in your shell)."
        )
    return value


# --------------------------------------------------------------------------
# Visibility gate
# --------------------------------------------------------------------------


def memory_gate(result: Any) -> tuple[str, str]:
    """Return (decision, human reason) for a RetrieveResult.

    Order matters: a hold beats records, prompt text and cache flags.
    """
    visibility = getattr(result, "memory_visibility", None)
    if visibility is not None:
        state = getattr(visibility, "state", "unknown")
        scope = getattr(visibility, "scope", "unknown")
        return "held", f"memory_visibility={state} scope={scope}"

    if getattr(result, "preference_scope_request", None) is not None:
        return "scope_required", "preference_scope_request present"

    if getattr(result, "preference_decisions", None):
        return "choice_required", "preference_decisions unresolved"

    if getattr(result, "is_passthrough", False):
        return "bypassed", "is_passthrough=true"

    items = getattr(result, "items", None) or []
    if items:
        return "available", f"{len(items)} record(s)"
    return "empty", "no records and no hold"


# --------------------------------------------------------------------------
# Responder
# --------------------------------------------------------------------------


def detect_layout(items: list[Any]) -> tuple[str, list[dict[str, Any]]]:
    """Which formatting preference did retrieval actually return?"""
    bullets = 0
    paragraphs = 0
    evidence: list[dict[str, Any]] = []

    for item in items or []:
        text = str(getattr(item, "content", ""))
        low = text.lower()
        is_bullet = any(token in low for token in BULLET_PATTERN)
        is_para = any(token in low for token in PARAGRAPH_PATTERN)
        if not (is_bullet or is_para):
            continue
        layout = "bullets" if is_bullet else "paragraph"
        evidence.append({"id": getattr(item, "id", "?"), "content": text, "layout": layout})
        if is_bullet:
            bullets += 1
        if is_para:
            paragraphs += 1

    if bullets and paragraphs:
        return "conflict", evidence
    if bullets:
        return "bullets", evidence
    if paragraphs:
        return "paragraph", evidence
    return "none", evidence


def render_status(layout: str) -> str:
    if layout == "bullets":
        return "\n".join(f"- {fact}" for fact in ATLAS_FACTS)
    return ATLAS_PARAGRAPH


def build_reply(result: Any, question: str) -> dict[str, Any]:
    """Deterministic reply. Called only after the gate allows generation."""
    decision, reason = memory_gate(result)

    if decision == "held":
        return {
            "text": (
                "I can't answer that right now - your memory context is "
                f"{reason}. I won't guess at a stored preference. Please try again shortly."
            ),
            "withheld": True,
            "layout": None,
        }

    if decision in ("scope_required", "choice_required"):
        return {
            "text": (
                "Before I answer: MemoryOS needs an explicit choice from you about which "
                "scope or value applies. I will not pick one on your behalf."
            ),
            "withheld": True,
            "layout": None,
        }

    if not any(word in question.lower() for word in ("status", "update", "progress", "atlas")):
        return {
            "text": "I can help with that. (Mock responder - no LLM is wired into this build.)",
            "withheld": False,
            "layout": None,
        }

    if decision in ("empty", "bypassed"):
        return {
            "text": (
                "I do not have any stored context for you yet, so I cannot give a Project Atlas "
                "update in your preferred format. Save a preference first, then ask again."
            ),
            "withheld": False,
            "layout": None,
        }

    layout, evidence = detect_layout(getattr(result, "items", None) or [])
    if layout == "conflict":
        return {
            "text": (
                "MemoryOS returned both a bullet-point and a short-paragraph preference, so the "
                "correction has not fully superseded the older record. I won't silently pick one.\n\n"
                "Bulleted form:\n"
                + render_status("bullets")
                + "\n\nParagraph form:\n"
                + render_status("paragraph")
            ),
            "withheld": False,
            "layout": "conflict",
            "evidence": evidence,
        }

    if layout == "none":
        return {
            "text": "I found context for you but no stored formatting preference:\n\n"
            + render_status("paragraph"),
            "withheld": False,
            "layout": "none",
            "evidence": evidence,
        }

    return {
        "text": render_status(layout),
        "withheld": False,
        "layout": layout,
        "evidence": evidence,
    }
