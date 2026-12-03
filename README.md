# Atlas Agent — MemoryOS integration

A small chatbot that remembers one synthetic user across sessions by retrieving
governed context from [MemoryOS](https://docs.memoryo.dev/introduction) **before**
it generates a reply. Built for the MemoryOS technical assessment (Tasks 1–5).

- **Owner used throughout:** `atlas_test_user_01` (synthetic, stable across every session)
- **Responder:** deterministic mock — no LLM is called anywhere in this repo
- **Stack:** static front end + one Netlify Function (Node 20, zero npm dependencies) + a Python CLI

---

## What it demonstrates

| Task | Where it lives | What happens |
| --- | --- | --- |
| 1. Connect & API key | `netlify/functions/api.js` (`opRetrieve`), `cli/verify.py::task1` | `POST /v1/memories/retrieve` against the hosted API with a workspace key |
| 2. Save & job result | `opRemember`, `cli/verify.py::task2` | `POST /v1/memories/add` → `queued` + `job_id`, then `GET /v1/memories/jobs/{id}` until terminal |
| 3. Fresh-session recall | `opChat`, `cli/verify.py::task3` | New session, no transcript sent; retrieval happens first, the reply follows the saved format |
| 4. Preference correction | `opCorrect`, `cli/verify.py::task4` | Follow-up user turn ("use a short paragraph"), then a fresh-session re-read to prove the new value is current |
| 5. Fallback & visibility | `opChat` with `simulate`, `cli/verify.py::task5` | Simulated timeout → clean fallback; `memory_visibility` hold → generation skipped |

The gate that runs before every reply (`memoryGate` in `api.js`, `memory_gate()` in `cli/common.py`) checks, in this order:

1. `memory_visibility` present → stop the dependent answer
2. `preference_scope_request` present → ask the application/user for scope
3. `preference_decisions` non-empty → ask for the explicit choice
4. `is_passthrough` → no-memory path
5. records → use them as data
6. nothing → do not invent recall

---

## Versions

| Component | Version |
| --- | --- |
| Python | 3.12.16 |
| Node | 20.20.2 |
| `memoryo-sdk` (PyPI) | 0.1.2 |
| `memoryo-sdk` (npm, mirrored by the REST layer) | 0.1.3 |
| API base | `https://api.memoryo.dev` |

The Netlify Function talks to the REST API directly with `fetch`, so the
deployment has **no build step and no npm dependencies**. The Python CLI uses the
official SDK.

## Environment variables

Copy `.env.example` to `.env` and fill in your own key. Never commit `.env`.

| Name | Required | Purpose |
| --- | --- | --- |
| `MEMORYOS_API_KEY` | yes | Workspace API key. Server-side only. |
| `MEMORYOS_API_URL` | no | Defaults to `https://api.memoryo.dev` |
| `MEMORYOS_TEST_OWNER` | no | Defaults to `atlas_test_user_01` |
| `MEMORYOS_TIMEOUT_MS` | no | Per-call bound, default `8000` |

---

## Run it

### A. Locally (web app)

```bash
git clone https://github.com/Sanjai0406/memoryos-atlas-agent.git
cd memoryos-atlas-agent
cp .env.example .env          # paste your key into MEMORYOS_API_KEY
node dev-server.js            # http://localhost:8888
```

`dev-server.js` has no dependencies: it serves `public/` and mounts the same
handler Netlify runs, so local and deployed behaviour match.

### B. Locally (CLI)

```bash
pip install -r requirements.txt
cp .env.example .env
python cli/verify.py          # Tasks 1-5, writes logs/verify-run.md + .json
python cli/agent.py           # interactive chat
python cli/agent.py -q "Give me a status update on Project Atlas."
```

`python cli/verify.py --fresh` uses a brand-new synthetic owner id, useful when
you want a clean run after a correction has already been applied.

### C. Deploy to Netlify

1. Push this repo to GitHub (already done).
2. In Netlify: **Add new site → Import an existing project → GitHub → this repo.**
   `netlify.toml` sets publish `public`, functions `netlify/functions`, no build command.
3. **Site configuration → Environment variables** → add `MEMORYOS_API_KEY`
   (and optionally `MEMORYOS_API_URL`). Scope it to Functions.
4. Deploy. Open the site, go to the **Verification** tab, press **Run Tasks 1–5**.

The key is read only in `netlify/functions/api.js` and never reaches the browser.

### D. Offline, with no credentials

```bash
python tools/stub_server.py                                     # terminal 1
MEMORYOS_API_URL=http://127.0.0.1:18099 \
MEMORYOS_API_KEY=mem_local_stub \
MEMORYOS_TEST_OWNER=atlas_stub_user python cli/verify.py         # terminal 2
```

`tools/stub_server.py` is **not** MemoryOS — it is a small imitation used to
develop the client paths without spending extraction credits. Anything produced
against it is not live evidence.

---

## How the five tasks are proved

Open the site, **Verification** tab, **Run Tasks 1–5**. Each row records what the
API actually returned — job ids, `memories_created`, gate decision, reply layout.
**Copy grid** gives you a markdown table for the submission form; **Download log**
gives the full JSON trace.

`cli/verify.py` produces the same grid in the terminal and writes
`logs/verify-run.md`.

## Design notes

- **Polling lives outside the chat turn.** `wait_for_job(timeout=120)` can block
  for two minutes. That is fine in a setup script and wrong in a live turn, so the
  serverless function returns right after admission and the browser polls. This
  is also why the app works at all on Netlify, where a function is capped at 10s.
- **One stable owner, many sessions.** No server-side transcript exists. "New
  session" clears the client only; recall has to come from retrieval, which is
  exactly what Task 3 checks.
- **Correction path chosen:** a follow-up user turn submitted as
  `source_kind: "direct_user_input"`, i.e. the governed automatic transition. The
  UI also handles the two branches the backend may take instead — an A/B
  `clarification` and a `source_review` card — and reports them as **Blocked**
  rather than guessing. The optional typed-replacement path
  (`preference_claims` with `commitment: "replacement"`) is implemented behind
  `mode: "typed"`; it needs `EXPLICIT_PREFERENCE_CLAIMS_ENABLED` on the backend
  and a real target id/version, and returns `409 PREF_409` otherwise.
- **Simulated is always labelled.** Simulated responses carry `simulated: true`,
  the UI prints a SIMULATED tag, and the CLI prints a warning before that section.

## Screenshots

`docs/screenshots/` shows the UI **running against the local stub**, not the live
API — included to show layout and the verification output format. Replace them
with your own live captures after your first real run.

## Repository layout

```
public/                     chat UI, memory inspector, verification runner
netlify/functions/api.js    the only server-side code; owns the API key
netlify.toml                publish dir, functions dir, /api/* redirect
dev-server.js               dependency-free local runner (same handler)
cli/common.py               env loading, visibility gate, mock responder
cli/agent.py                interactive CLI agent (SDK)
cli/verify.py               Tasks 1-5 harness (SDK), writes logs/
tools/stub_server.py        local imitation of the API, for offline dev only
docs/                       architecture notes, screenshots
SUBMISSION.md               grid + Part 2 client explanation + Part 3 DX feedback
```

## Licence / data

Synthetic data only. No real user data, no personal data, no load testing.
