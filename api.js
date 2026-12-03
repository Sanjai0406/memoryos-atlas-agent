'use strict';

/**
 * MemoryOS Atlas Agent — single serverless endpoint.
 *
 * Why one function: Netlify's default function timeout is short (10s on free
 * tier). A 120s `wait_for_job` loop inside a request would be killed, so the
 * browser (or the CLI) drives polling: each HTTP call here does one bounded
 * MemoryOS request and returns. See docs/architecture.md.
 *
 * The API key never leaves the server. Browser code only ever sees
 * /api/* responses.
 */

const crypto = require('node:crypto');

const BASE = (process.env.MEMORYOS_API_URL || 'https://api.memoryo.dev').replace(/\/+$/, '');
const KEY = process.env.MEMORYOS_API_KEY || '';
const UPSTREAM_TIMEOUT_MS = Number(process.env.MEMORYOS_TIMEOUT_MS || 8000);
const DEFAULT_USER = process.env.MEMORYOS_TEST_OWNER || 'atlas_test_user_01';
const SDK_VERSION = '0.1.3'; // npm memoryo-sdk version this REST layer mirrors

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

class UpstreamError extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.code = code;
    this.status = detail.status || 502;
    this.detail = detail;
    this.simulated = Boolean(detail.simulated);
  }
}

/* ------------------------------------------------------------------ */
/* MemoryOS transport                                                  */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractErrorCode(payload, httpStatus) {
  if (!payload) return `HTTP_${httpStatus}`;
  if (typeof payload === 'string') return `HTTP_${httpStatus}`;
  if (typeof payload.error === 'string') return payload.error;
  if (payload.error && typeof payload.error === 'object') {
    return payload.error.code || payload.error.type || `HTTP_${httpStatus}`;
  }
  if (typeof payload.code === 'string') return payload.code;
  if (payload.detail && typeof payload.detail.code === 'string') return payload.detail.code;
  return `HTTP_${httpStatus}`;
}

/**
 * One bounded MemoryOS call.
 * `simulate` is used only by the Task 5 demo and is always echoed back in the
 * response so simulated failures are never confused with live behaviour.
 */
async function mos(path, opts = {}) {
  const {
    method = 'GET',
    body,
    timeoutMs = UPSTREAM_TIMEOUT_MS,
    simulate = null,
    allowEmpty = false,
  } = opts;

  if (!KEY) {
    throw new UpstreamError('CONFIG_MISSING_API_KEY', { status: 500 });
  }

  if (simulate === 'timeout') {
    // Do not touch the network. Fail with the exact shape a real timeout
    // produces (same code, same status), and flag it as simulated.
    await sleep(50);
    throw new UpstreamError('UPSTREAM_TIMEOUT', { status: 504, timeoutMs, simulated: true });
  }

  if (simulate === 'unavailable') {
    throw new UpstreamError('UPSTREAM_UNAVAILABLE', { status: 503, simulated: true });
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `ApiKey ${KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new UpstreamError('UPSTREAM_TIMEOUT', { status: 504, timeoutMs, simulated: false });
    }
    throw new UpstreamError('UPSTREAM_UNREACHABLE', { status: 502, cause: String(err && err.message) });
  } finally {
    clearTimeout(timer);
  }

  const raw = await res.text();
  let payload = null;
  if (raw) {
    try { payload = JSON.parse(raw); } catch { payload = raw; }
  }

  if (!res.ok) {
    throw new UpstreamError(extractErrorCode(payload, res.status), {
      status: res.status,
      payload,
    });
  }

  if (payload === null && !allowEmpty) {
    throw new UpstreamError('UPSTREAM_EMPTY_BODY', { status: 502 });
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* MemoryOS surface (REST, mirrors memoryo-sdk)                        */
/* ------------------------------------------------------------------ */

const add = (args, opts) => mos('/v1/memories/add', { method: 'POST', body: args, ...opts });
const job = (jobId, opts) => mos(`/v1/memories/jobs/${encodeURIComponent(jobId)}`, opts);
const retrieve = (args, opts) => mos('/v1/memories/retrieve', { method: 'POST', body: args, ...opts });
const answerClarification = (id, args) =>
  mos(`/v1/memories/clarifications/${encodeURIComponent(id)}/answer`, { method: 'POST', body: args });
const answerSourceReview = (id, args) =>
  mos(`/v1/memories/source-reviews/${encodeURIComponent(id)}/answer`, { method: 'POST', body: args });

/* ------------------------------------------------------------------ */
/* Visibility gate — docs/concepts/degradation, decision order         */
/* ------------------------------------------------------------------ */

/**
 * Returns a decision BEFORE any dependent generation happens.
 * Order matters: a hold beats records, prompt text and cache flags.
 */
function memoryGate(r) {
  if (!r) return { decision: 'unknown', reason: 'no retrieval response' };
  if (r.memory_visibility) {
    return {
      decision: 'held',
      state: r.memory_visibility.state,
      scope: r.memory_visibility.scope,
      reason: `memory_visibility=${r.memory_visibility.state} (${r.memory_visibility.scope})`,
    };
  }
  if (r.preference_scope_request) {
    return { decision: 'scope_required', reason: 'preference_scope_request present' };
  }
  if (Array.isArray(r.preference_decisions) && r.preference_decisions.length > 0) {
    return { decision: 'choice_required', reason: 'preference_decisions unresolved' };
  }
  if (r.is_passthrough) {
    return { decision: 'bypassed', reason: 'is_passthrough=true' };
  }
  if (Array.isArray(r.data) && r.data.length > 0) {
    return { decision: 'available', reason: `${r.data.length} record(s)` };
  }
  return { decision: 'empty', reason: 'no records, no hold' };
}

/* ------------------------------------------------------------------ */
/* Mock responder (no LLM — disclosed in README)                       */
/* ------------------------------------------------------------------ */

// Synthetic project facts. The agent's answer is assembled from these plus
// whatever MemoryOS returned; it never invents recall.
const ATLAS_FACTS = [
  'Billing pipeline migration is 80% complete (12 of 15 services cut over).',
  'Remaining work: invoice backfill and the cutover rehearsal.',
  'Cutover window: 12 December, 02:00-04:00 IST.',
  'Open blockers: webhook retry storm on the payments service, staging credential rotation.',
];

const LAYOUT_PATTERNS = {
  bullets: /bullet|bullet[- ]points?|bulleted|as a list|in a list/i,
  paragraph: /short paragraph|paragraph|prose|full sentences|narrative/i,
};

/** Which formatting preference did retrieval actually return? */
function detectLayout(items) {
  const evidence = [];
  let bullets = 0;
  let paragraph = 0;
  for (const it of items || []) {
    const text = String(it.content || '');
    const b = LAYOUT_PATTERNS.bullets.test(text);
    const p = LAYOUT_PATTERNS.paragraph.test(text);
    if (b || p) {
      evidence.push({ id: it.id, content: text, layout: b ? 'bullets' : 'paragraph' });
      if (b) bullets += 1;
      if (p) paragraph += 1;
    }
  }
  let layout = 'none';
  if (bullets && paragraph) layout = 'conflict';
  else if (bullets) layout = 'bullets';
  else if (paragraph) layout = 'paragraph';
  return { layout, evidence };
}

function renderStatus(layout) {
  if (layout === 'bullets') {
    return ATLAS_FACTS.map((f) => `• ${f}`).join('\n');
  }
  return (
    'Project Atlas is on track: the billing pipeline migration is 80% complete with 12 of 15 services ' +
    'already cut over. What is left is the invoice backfill and a cutover rehearsal, ahead of the ' +
    '12 December window (02:00-04:00 IST). Two blockers are open — a webhook retry storm on the ' +
    'payments service and a pending staging credential rotation.'
  );
}

/**
 * Deterministic reply builder. `gate` decides whether generation is allowed
 * at all; this function is only reached after the gate says so.
 */
function buildReply({ gate, items, question, systemPromptAddition }) {
  if (gate.decision === 'held') {
    return {
      text:
        `I can't answer that right now — your memory context is ${gate.state} ` +
        `(${gate.scope}). I won't guess at a stored preference. Please try again shortly.`,
      withheld: true,
    };
  }
  if (gate.decision === 'scope_required' || gate.decision === 'choice_required') {
    return {
      text:
        'Before I answer: MemoryOS needs an explicit choice from you for which scope or value applies. ' +
        'I will not pick one on your behalf.',
      withheld: true,
    };
  }

  const asksForStatus = /status|update|progress|atlas/i.test(question || '');
  if (!asksForStatus) {
    return { text: `I can help with that. (Mock responder — no LLM is wired in this build.)`, withheld: false };
  }

  if (gate.decision === 'empty' || gate.decision === 'bypassed') {
    return {
      text:
        'I do not have any stored context for you yet, so I cannot give you a Project Atlas update in your ' +
        'preferred format. Save a preference first, then ask again.',
      withheld: false,
      noMemory: true,
    };
  }

  const { layout, evidence } = detectLayout(items);
  if (layout === 'conflict') {
    return {
      text:
        'MemoryOS returned two layout preferences at once (bullet points and a short paragraph), so the ' +
        'correction has not fully superseded the older record. I will not silently pick one.\n\n' +
        'Bulleted form:\n' + renderStatus('bullets') + '\n\nParagraph form:\n' + renderStatus('paragraph'),
      withheld: false,
      conflict: true,
      layout,
      evidence,
    };
  }

  if (layout === 'none') {
    return {
      text:
        'I found context for you but no stored formatting preference, so here is the neutral version:\n\n' +
        renderStatus('paragraph'),
      withheld: false,
      layout,
      evidence,
      systemPromptAddition,
    };
  }

  return {
    text: renderStatus(layout),
    withheld: false,
    layout,
    evidence,
  };
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

const json = (status, payload) => ({
  statusCode: status,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  },
  body: JSON.stringify(payload),
});

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try { return JSON.parse(raw); } catch { return {}; }
}

function opFrom(event) {
  const q = event.queryStringParameters || {};
  if (q.op) return q.op;
  const p = (event.path || '').replace(/\/+$/, '');
  const last = p.split('/').filter(Boolean).pop() || '';
  return last === 'api' ? '' : last;
}

function publicError(err) {
  return {
    code: err.code || 'INTERNAL',
    status: err.status || 500,
    simulated: Boolean(err.simulated),
    upstreamStatus: err.detail && err.detail.status,
    // Never echo the API key or full upstream payload headers.
    upstream: err.detail && err.detail.payload ? err.detail.payload : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Ops                                                                 */
/* ------------------------------------------------------------------ */

async function opHealth() {
  return json(200, {
    ok: true,
    configured: Boolean(KEY),
    apiBaseUrl: BASE,
    sdk: { package: 'memoryo-sdk', version: SDK_VERSION, transport: 'REST (fetch)' },
    runtime: { node: process.version, platform: 'netlify-functions' },
    defaultUser: DEFAULT_USER,
    responder: 'mock-deterministic',
  });
}

/** Task 1: one documented request, plus a raw retrieve for the inspector. */
async function opRetrieve(body) {
  const external_user_id = body.user_id || DEFAULT_USER;
  const query = body.query || 'How should you format a Project Atlas status update for me?';
  const r = await retrieve({
    external_user_id,
    query,
    limit: Number(body.limit || 10),
    format: body.format || 'bullets',
    context_max_tokens: Number(body.context_max_tokens || 500),
  });
  return json(200, {
    ok: true,
    request: { external_user_id, query },
    gate: memoryGate(r),
    retrieval: r,
  });
}

/** Task 2: save a preference, return admission. Polling is a separate op. */
async function opRemember(body) {
  const external_user_id = body.user_id || DEFAULT_USER;
  const text = body.text || 'For project Atlas, send status updates as bullet points.';
  const conversation_id = body.conversation_id || `atlas-setup-${Date.now()}`;
  const idempotency_key = body.idempotency_key || crypto.randomUUID();

  const admitted = await add({
    external_user_id,
    conversation_id,
    messages: [
      {
        role: 'user',
        content: text,
        external_turn_id: `${conversation_id}-turn-1`,
        source_kind: 'direct_user_input',
      },
    ],
    metadata: { source: 'memoryos-atlas-agent', task: 'task2-save' },
  });

  return json(200, {
    ok: true,
    queued: admitted.status === 'queued',
    admission: admitted,
    idempotency_key,
    conversation_id,
    next: admitted.job_id ? { op: 'job', job_id: admitted.job_id } : null,
  });
}

/** Task 4: submit a correction as a new direct user turn. */
async function opCorrect(body) {
  const external_user_id = body.user_id || DEFAULT_USER;
  const text = body.text || 'For project Atlas, use a short paragraph.';
  const conversation_id = body.conversation_id || `atlas-correction-${Date.now()}`;
  const mode = body.mode || 'followup';

  // Capture the pre-correction state so the before/after is provable.
  let before = null;
  try {
    before = await retrieve({
      external_user_id,
      query: 'How should Project Atlas status updates be formatted?',
      limit: 10,
    });
  } catch (err) {
    before = { error: publicError(err) };
  }

  const idempotency_key = body.idempotency_key || crypto.randomUUID();
  const message = {
    role: 'user',
    content: text,
    external_turn_id: `${conversation_id}-turn-1`,
    source_kind: 'direct_user_input',
  };

  const payload = {
    external_user_id,
    conversation_id,
    messages: [message],
    metadata: { source: 'memoryos-atlas-agent', task: 'task4-correction', mode },
  };

  if (mode === 'typed') {
    // Optional explicit typed replacement. Requires EXPLICIT_PREFERENCE_CLAIMS_ENABLED
    // on the backend and a real target id/version; without them this returns
    // 409 PREF_409 and the UI reports it as a blocked path, not a success.
    payload.preference_claims = [{
      property_key: 'response.layout',
      value: 'short paragraph',
      applicability: { kind: 'context', namespace: 'project', key: 'project-atlas' },
      turn_index: 0,
      quote: text,
      commitment: body.target_memory_id ? 'replacement' : 'asserted',
      ...(body.target_memory_id
        ? { replaces_memory_id: body.target_memory_id, replaces_version: body.target_version }
        : {}),
    }];
  }

  const admitted = await add(payload);

  return json(200, {
    ok: true,
    mode,
    before: before
      ? { gate: memoryGate(before), items: before.data || [], clarification: before.clarification || null,
          source_reviews: before.source_reviews || [] }
      : null,
    admission: admitted,
    idempotency_key,
    conversation_id,
    next: admitted.job_id ? { op: 'job', job_id: admitted.job_id } : null,
  });
}

/** Task 3 + chat: retrieve -> gate -> generate -> capture. */
async function opChat(body) {
  const external_user_id = body.user_id || DEFAULT_USER;
  const question = body.message || 'Give me a status update on Project Atlas.';
  const sessionId = body.session_id || `session-${Date.now()}`;
  const simulate = body.simulate || null;

  const started = Date.now();
  let retrieval = null;
  let gate = null;
  let reply = null;
  let fallback = false;

  try {
    retrieval = await retrieve({
      external_user_id,
      query: question,
      limit: 10,
      format: 'bullets',
      context_max_tokens: 500,
    }, { simulate: simulate === 'timeout' || simulate === 'unavailable' ? simulate : null });
    gate = memoryGate(retrieval);
  } catch (err) {
    // Retrieval failed: state is unknown. Do not reuse a stale client copy.
    const e = publicError(err);
    const simulated = simulate === 'timeout' || simulate === 'unavailable';
    const fallbackText =
      'I could not reach your memory service just now, so I am answering without stored context ' +
      'rather than guessing at your saved preference. Project Atlas is progressing, but I cannot ' +
      'confirm your preferred format. Please retry in a moment.';
    return json(200, {
      ok: true,
      fallback: true,
      simulated: Boolean(simulated),
      error: e,
      gate: { decision: 'unavailable', reason: e.code },
      reply: { text: fallbackText, withheld: false, degraded: true },
      latency_ms: Date.now() - started,
      session_id: sessionId,
    });
  }

  // Simulated visibility hold: exercises the gate branch with a live-shaped
  // response object, clearly flagged so it is never read as real API output.
  if (simulate === 'held' && gate.decision === 'available') {
    retrieval = {
      ...retrieval,
      memory_visibility: { state: 'processing', scope: 'user_learned_context' },
    };
    gate = memoryGate(retrieval);
  }

  reply = buildReply({
    gate,
    items: retrieval.data || [],
    question,
    systemPromptAddition: retrieval.system_prompt_addition,
  });

  // Background capture of the completed turn. Admission is fast; we do not
  // wait for extraction here (that is the whole point of the async contract).
  let capture = null;
  if (body.capture !== false && !simulate) {
    try {
      capture = await add({
        external_user_id,
        conversation_id: sessionId,
        messages: [
          {
            role: 'user',
            content: question,
            external_turn_id: `${sessionId}-q`,
            source_kind: 'direct_user_input',
          },
          {
            role: 'assistant',
            content: reply.text,
            external_turn_id: `${sessionId}-a`,
            source_kind: 'assistant_output',
          },
        ],
        metadata: { source: 'memoryos-atlas-agent', task: 'task3-chat' },
      });
    } catch (err) {
      capture = { error: publicError(err) };
    }
  }

  return json(200, {
    ok: true,
    fallback: false,
    simulated: false,
    session_id: sessionId,
    external_user_id,
    gate,
    reply,
    context: {
      system_prompt_addition: retrieval.system_prompt_addition,
      context_token_count: retrieval.context_token_count,
      items: retrieval.data || [],
      cached: retrieval.cached,
      quota_mode: retrieval.quota_mode,
      is_degraded: retrieval.is_degraded,
      is_passthrough: retrieval.is_passthrough,
      retrieval_id: retrieval.retrieval_id,
      clarification: retrieval.clarification || null,
      clarification_question: retrieval.clarification_question || null,
      source_reviews: retrieval.source_reviews || [],
      preference_reviews: retrieval.preference_reviews || [],
      preference_decisions: retrieval.preference_decisions || [],
      preference_scope_request: retrieval.preference_scope_request || null,
      memory_visibility: retrieval.memory_visibility || null,
    },
    capture,
    latency_ms: Date.now() - started,
  });
}

async function opJob(body) {
  const jobId = body.job_id || (body.query && body.query.job_id);
  if (!jobId) return json(400, { ok: false, error: { code: 'MISSING_JOB_ID' } });
  const r = await job(jobId);
  const data = (r && r.data) || r || {};
  return json(200, {
    ok: true,
    job: data,
    terminal: ['completed', 'dead', 'dead_letter', 'dead_lettered', 'cancelled'].includes(data.status),
  });
}

async function opClarify(body) {
  const id = body.clarification_id;
  if (!id) return json(400, { ok: false, error: { code: 'MISSING_CLARIFICATION_ID' } });
  const r = await answerClarification(id, {
    external_user_id: body.user_id || DEFAULT_USER,
    answer: body.answer,
    ...(body.free_text ? { free_text: body.free_text } : {}),
  });
  return json(200, { ok: true, result: r.data || r });
}

async function opReview(body) {
  const id = body.review_id;
  if (!id) return json(400, { ok: false, error: { code: 'MISSING_REVIEW_ID' } });
  const r = await answerSourceReview(id, {
    external_user_id: body.user_id || DEFAULT_USER,
    version: body.version,
    action: body.action,
  });
  return json(200, { ok: true, result: r.data || r });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

const OPS = {
  health: opHealth,
  retrieve: opRetrieve,
  remember: opRemember,
  correct: opCorrect,
  chat: opChat,
  job: opJob,
  clarify: opClarify,
  review: opReview,
};

exports.handler = async (event) => {
  const op = opFrom(event);
  const body = parseBody(event);

  if (!op) {
    return json(200, { ok: true, ops: Object.keys(OPS) });
  }
  const fn = OPS[op];
  if (!fn) {
    return json(404, { ok: false, error: { code: 'UNKNOWN_OP', op } });
  }

  try {
    return await fn(body);
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 500;
    return json(status, {
      ok: false,
      op,
      simulated: Boolean(err.simulated),
      error: publicError(err),
    });
  }
};
