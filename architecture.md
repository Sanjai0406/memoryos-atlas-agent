# Architecture notes

## Why the browser polls instead of the server

MemoryOS is asynchronous by design: `add()` returns `queued` and a `job_id`, and
the documented way to confirm storage is `wait_for_job(timeout=120)`. That is
correct for a setup script and wrong for two other places:

- **A live chat turn.** Blocking two minutes to confirm extraction turns a
  responsive chat into a hung one. The user asked a question; they do not want to
  wait for an extraction job they never asked about.
- **A Netlify Function.** The default execution limit is 10 seconds. A 120-second
  poll loop would be killed mid-flight, which is worse than not polling: the write
  is admitted, the response is lost, and the caller cannot tell the difference
  between "failed" and "still running".

So the split is:

```
browser ──POST /api/chat──► function ──retrieve──► MemoryOS   (one bounded call)
                             function ──add──────► MemoryOS   (admission only)
        ◄──reply + job_id───
browser ──POST /api/job────► function ──GET jobs/{id}──► MemoryOS  (repeat until terminal)
```

Each HTTP call does one bounded MemoryOS request. The client owns the loop and the
budget (`POLL_BUDGET_MS = 90s`), and keeps the original job id if the budget runs
out — it never re-submits to make polling succeed.

The CLI keeps the blocking version (`wait_for_job`), because a verification script
is exactly the case the docs recommend it for. Having both in one repo is the
point: the same operation, two correct call patterns.

## Gate order, and why it is a separate function

`memoryGate()` in `netlify/functions/api.js` and `memory_gate()` in
`cli/common.py` implement the decision order from the Visibility & Fallback docs:

| Order | Signal | Behaviour |
| --- | --- | --- |
| 1 | `memory_visibility` | stop the dependent answer, show processing/unavailable |
| 2 | `preference_scope_request` | ask for applicability, never infer it from wording |
| 3 | `preference_decisions` | ask for the explicit choice |
| 4 | `is_passthrough` | no-memory path |
| 5 | records present | use as data |
| 6 | nothing | do not invent recall |

Two properties matter more than the order itself:

- **A hold beats records.** A response can carry both records and
  `memory_visibility`. The gate returns `held` and `buildReply()` never sees the
  records, so stale context cannot leak into a reply.
- **Generation is downstream of the gate.** `buildReply()` is only called after
  `memoryGate()` returns. There is no code path where a reply is built and the
  gate is consulted afterwards. Swapping the mock responder for a real model means
  passing `system_prompt_addition` as a system message at that same point; the
  gate does not move.

## Correction path

Task 4 asks for a specific path to be named. The default here is the **governed
automatic transition via a follow-up user turn**:

1. `POST /v1/memories/add` with the corrected sentence as
   `source_kind: "direct_user_input"` (the user actually said it, so the evidence
   origin is honest).
2. Poll the job to terminal.
3. Open a **fresh session** and retrieve again — the proof is the new reply's
   layout, not the job's `completed` status. A completed job is not a guarantee
   that a new current value exists.

Two other outcomes are handled rather than papered over:

- The backend returns an A/B `clarification` → the UI reports **Blocked** and
  prints the options; answering needs the real user's choice, so the app exposes
  `POST /api/clarify` and the CLI `--answer-clarification` instead of guessing.
- The backend returns a `source_review` card → **Blocked**, with the card's own
  actions offered through `POST /api/review`.

If retrieval returns *both* a bullet-point and a paragraph preference, the reply
says so and shows both renderings. That is a deliberate failure mode: silently
picking the top-ranked record is how a stale preference gets asserted as current.

The optional typed replacement (`mode: "typed"`, `preference_claims` with
`commitment: "replacement"` and `replaces_memory_id`/`replaces_version`) is
implemented but not the default, because it requires
`EXPLICIT_PREFERENCE_CLAIMS_ENABLED` and a real target binding; without them the
API answers `409 PREF_409` and the app reports that as a blocked path.

## What is simulated, and how it is marked

`POST /api/chat` accepts `simulate: "timeout" | "unavailable" | "held"`.

- `timeout` and `unavailable` short-circuit before any network call and raise the
  same `UpstreamError` shape a real failure produces (`UPSTREAM_TIMEOUT` /
  `UPSTREAM_UNAVAILABLE`), so the fallback branch is the same code that runs in
  production.
- `held` takes a **real** retrieval and overlays a `memory_visibility` object, so
  the gate branch is exercised with a live-shaped payload.

Every simulated response carries `simulated: true`; the UI prints a SIMULATED tag
and the CLI prints a warning line. No other part of the app fabricates a MemoryOS
response.

## Local stub

`tools/stub_server.py` imitates `add`, `jobs/{id}` and `retrieve` in memory,
including superseding an older layout preference when a new one is written. It
exists so the client paths can be developed without spending extraction credits,
and so the repo runs with no credentials. It is not MemoryOS, and its output must
never be submitted as live evidence.
