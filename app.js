'use strict';

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const API = '/api';
const USER_ID = 'atlas_test_user_01';
const POLL_MS = 2000;
const POLL_BUDGET_MS = 90000;

const PREF_BULLETS = 'For project Atlas, send status updates as bullet points.';
const PREF_PARAGRAPH = 'For project Atlas, use a short paragraph.';
const QUESTION = 'Give me a status update on Project Atlas.';

let sessionId = newSessionId();
const runLog = [];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Function declaration, not an arrow const: this is called during initial
// evaluation, above, so it must already be hoisted.
function newSessionId() {
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
const nowISO = () => new Date().toISOString();

function log(entry) {
  runLog.push({ at: nowISO(), ...entry });
  const box = $('#verify-log');
  if (box) box.textContent = runLog.map(formatLogLine).join('\n');
}

function formatLogLine(e) {
  const head = `[${e.at}] ${e.step || 'info'}`;
  const body = e.detail ? ` :: ${typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)}` : '';
  return head + body;
}

async function call(op, body = {}) {
  const res = await fetch(`${API}/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: USER_ID, ...body }),
  });
  let data = null;
  try { data = await res.json(); } catch { data = { ok: false, error: { code: 'BAD_JSON' } }; }
  if (!res.ok && data && data.ok !== true) {
    const err = new Error((data.error && data.error.code) || `HTTP_${res.status}`);
    err.payload = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Poll the original job id until terminal or budget exhausted. */
async function pollJob(jobId, budgetMs = POLL_BUDGET_MS) {
  const started = Date.now();
  let last = null;
  let attempts = 0;
  while (Date.now() - started < budgetMs) {
    attempts += 1;
    try {
      const r = await call('job', { job_id: jobId });
      last = r.job;
      log({ step: 'job poll', detail: { attempt: attempts, job_id: jobId, status: last.status } });
      if (r.terminal) return { job: last, attempts, timedOut: false };
    } catch (err) {
      log({ step: 'job poll error', detail: { attempt: attempts, code: err.message } });
      last = { status: 'poll_error', error: err.message };
    }
    await sleep(POLL_MS);
  }
  return { job: last, attempts, timedOut: true };
}

/* ------------------------------------------------------------------ */
/* Health                                                              */
/* ------------------------------------------------------------------ */

async function loadHealth() {
  const badge = $('#health-badge');
  try {
    const h = await call('health');
    if (h.configured) {
      badge.textContent = 'API key loaded';
      badge.className = 'badge badge-ok';
    } else {
      badge.textContent = 'MEMORYOS_API_KEY missing';
      badge.className = 'badge badge-bad';
    }
    $('#api-base').textContent = h.apiBaseUrl;
    $('#sdk-version').textContent = `${h.sdk.package} ${h.sdk.version} · ${h.sdk.transport}`;
    $('#user-badge').textContent = h.defaultUser;
    log({ step: 'health', detail: { configured: h.configured, api: h.apiBaseUrl, node: h.runtime.node } });
  } catch (err) {
    badge.textContent = 'API unreachable';
    badge.className = 'badge badge-bad';
    log({ step: 'health error', detail: err.message });
  }
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('is-active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('is-active'));
    tab.classList.add('is-active');
    $(`#panel-${tab.dataset.tab}`).classList.add('is-active');
  });
});

/* ------------------------------------------------------------------ */
/* Chat                                                               */
/* ------------------------------------------------------------------ */

function addMessage(role, payload) {
  const wrap = el('div', `msg msg-${role}`);
  const bubble = el('div', 'bubble');

  if (payload.tags && payload.tags.length) {
    payload.tags.forEach((t) => bubble.appendChild(el('span', `tag ${t.cls}`, t.label)));
  }

  const text = payload.text || '';
  // Render "• " lines as a real list; everything else as paragraphs.
  const lines = text.split('\n');
  const bullets = lines.filter((l) => l.trim().startsWith('• '));
  if (bullets.length >= 2) {
    const ul = el('ul');
    lines.forEach((line) => {
      const t = line.trim();
      if (!t) return;
      if (t.startsWith('• ')) ul.appendChild(el('li', null, t.slice(2)));
      else bubble.appendChild(el('p', null, t));
    });
    bubble.appendChild(ul);
  } else {
    text.split('\n\n').forEach((para) => {
      if (para.trim()) bubble.appendChild(el('p', null, para.trim()));
    });
  }

  wrap.appendChild(bubble);
  const box = $('#messages');
  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
  return wrap;
}

function gateLabel(gate) {
  if (!gate) return 'unknown';
  const extra = gate.state ? ` (${gate.state})` : '';
  return `${gate.decision}${extra} — ${gate.reason || ''}`;
}

function renderTurn(data) {
  const gateEl = $('#turn-gate');
  gateEl.textContent = gateLabel(data.gate);
  gateEl.className = `gate gate-${data.gate ? data.gate.decision : 'empty'}`;

  const c = data.context || {};
  const stats = $('#turn-stats');
  stats.innerHTML = '';
  const rows = [
    ['retrieval_id', c.retrieval_id || '—'],
    ['records', String((c.items || []).length)],
    ['context tokens', c.context_token_count == null ? '—' : String(c.context_token_count)],
    ['quota_mode', c.quota_mode || '—'],
    ['degraded', String(Boolean(c.is_degraded))],
    ['latency', `${data.latency_ms} ms`],
  ];
  rows.forEach(([k, v]) => {
    const d = el('div');
    d.appendChild(el('dt', null, k));
    d.appendChild(el('dd', 'mono', v));
    stats.appendChild(d);
  });

  $('#turn-context').textContent = c.system_prompt_addition
    ? c.system_prompt_addition
    : '(no system_prompt_addition returned)';
}

async function sendMessage(text) {
  const simTimeout = $('#sim-timeout').checked;
  const simHeld = $('#sim-held').checked;
  const simulate = simTimeout ? 'timeout' : simHeld ? 'held' : null;

  addMessage('user', { text });
  const pending = addMessage('agent', { text: '…' });

  try {
    const data = await call('chat', {
      message: text,
      session_id: sessionId,
      simulate,
    });

    const tags = [];
    if (data.simulated) tags.push({ cls: 'tag-sim', label: 'simulated failure' });
    if (data.fallback) tags.push({ cls: 'tag-fallback', label: 'fallback · no memory' });
    if (data.reply && data.reply.withheld) tags.push({ cls: 'tag-held', label: 'withheld' });
    if (data.reply && data.reply.conflict) tags.push({ cls: 'tag-warn', label: 'conflicting memories' });

    pending.remove();
    addMessage('agent', { text: data.reply.text, tags });
    renderTurn(data);
    log({ step: 'chat', detail: { session: sessionId, simulate: simulate || 'none', gate: data.gate.decision, layout: data.reply.layout || null } });
  } catch (err) {
    pending.remove();
    addMessage('agent', {
      text: `Request failed: ${err.message}. The serverless function returned no reply, so nothing was generated.`,
      tags: [{ cls: 'tag-fallback', label: 'error' }],
    });
    log({ step: 'chat error', detail: err.message });
  }
}

$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  sendMessage(text);
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('#chat-input').value = chip.dataset.fill;
    $('#chat-input').focus();
  });
});

$('#new-session').addEventListener('click', () => {
  sessionId = newSessionId();
  $('#session-id').textContent = sessionId;
  const box = $('#messages');
  box.innerHTML = '';
  addMessage('sys', {
    text: 'New session started. No transcript from the previous session is sent with the next message — ' +
          'the next reply is built from a fresh MemoryOS retrieval alone.',
  });
  log({ step: 'new session', detail: sessionId });
});

/* ------------------------------------------------------------------ */
/* Memory inspector                                                    */
/* ------------------------------------------------------------------ */

function renderRecords(items) {
  const box = $('#mem-items');
  box.innerHTML = '';
  if (!items || !items.length) {
    box.appendChild(el('p', 'muted', 'No records returned.'));
    return;
  }
  items.forEach((it) => {
    const card = el('div', 'record');
    const top = el('div', 'rc-top');
    const left = el('span', 'pill' + (it.category === 'preference' ? ' pill-pref' : ''), it.category || 'memory');
    const right = el('span', null, `rel ${Number(it.relevance_score || 0).toFixed(3)} · imp ${Number(it.importance_score || 0).toFixed(1)}`);
    top.appendChild(left);
    top.appendChild(right);
    card.appendChild(top);
    card.appendChild(el('div', 'rc-body', it.content));
    card.appendChild(el('div', 'rc-id', it.id));
    box.appendChild(card);
  });
}

async function runRetrieve() {
  const query = $('#mem-query').value.trim() || QUESTION;
  $('#mem-raw').textContent = 'Retrieving…';
  try {
    const data = await call('retrieve', { query });
    const g = data.gate;
    const gateEl = $('#mem-gate');
    gateEl.textContent = gateLabel(g);
    gateEl.className = `gate gate-${g.decision}`;
    renderRecords(data.retrieval.data);
    $('#mem-raw').textContent = JSON.stringify(data.retrieval, null, 2);
    log({ step: 'retrieve', detail: { gate: g.decision, records: (data.retrieval.data || []).length } });
  } catch (err) {
    $('#mem-raw').textContent = `Retrieve failed: ${err.message}\n\n${JSON.stringify(err.payload || {}, null, 2)}`;
    log({ step: 'retrieve error', detail: err.message });
  }
}

$('#mem-run').addEventListener('click', runRetrieve);

/* ------------------------------------------------------------------ */
/* Verification suite (Tasks 1-5)                                      */
/* ------------------------------------------------------------------ */

const RESULTS = new Map();

function setRow(n, status, evidence) {
  const row = document.querySelector(`#verify-rows tr:nth-child(${n})`);
  const cell = row.querySelector('td:nth-child(3)');
  cell.className = `st st-${status.toLowerCase()}`;
  cell.textContent = status;
  row.querySelector('td:nth-child(4)').textContent = evidence || '—';
  RESULTS.set(n, { task: n, status, evidence });
}

function resetRows() {
  for (let i = 1; i <= 5; i += 1) setRow(i, 'not attempted', '—');
}

function summariseJob(job) {
  if (!job) return 'no job';
  return `status=${job.status} created=${job.memories_created ?? '?'} ids=${(job.created_memory_ids || []).length} ` +
         `buffered=${job.pending_candidates_buffered ?? '?'} attempts=${job.attempts ?? '?'}`;
}

async function task1() {
  setRow(1, 'running', 'checking config and one documented request…');
  const h = await call('health');
  if (!h.configured) throw new Error('MEMORYOS_API_KEY is not set on the server');
  const r = await call('retrieve', { query: 'How should you format a Project Atlas status update for me?' });
  const n = (r.retrieval.data || []).length;
  log({ step: 'task1', detail: { api: h.apiBaseUrl, gate: r.gate.decision, records: n, retrieval_id: r.retrieval.retrieval_id } });
  setRow(1, 'PASS', `POST /v1/memories/retrieve → 200, gate=${r.gate.decision}, ${n} record(s), retrieval_id=${r.retrieval.retrieval_id || 'n/a'}`);
}

async function task2() {
  setRow(2, 'running', 'submitting preference, then polling the job…');
  const saved = await call('remember', { text: PREF_BULLETS });
  if (!saved.admission || saved.admission.status !== 'queued' || !saved.admission.job_id) {
    throw new Error(`not queued (status=${saved.admission && saved.admission.status}, blocked=${saved.admission && saved.admission.blocked_reason})`);
  }
  log({ step: 'task2 admitted', detail: { job_id: saved.admission.job_id, idempotency_key: saved.idempotency_key } });

  const { job, attempts, timedOut } = await pollJob(saved.admission.job_id);
  if (timedOut) {
    setRow(2, 'Blocked', `job ${saved.admission.job_id} still ${job && job.status} after ${attempts} polls; job id retained, no re-submit`);
    return;
  }
  if (job.status !== 'completed') {
    setRow(2, 'Fail', `job ${saved.admission.job_id} terminal status=${job.status} error=${job.error || job.error_summary || 'none'}`);
    return;
  }
  setRow(2, 'PASS', `job ${saved.admission.job_id} completed after ${attempts} poll(s); ${summariseJob(job)}`);
}

async function task3() {
  setRow(3, 'running', 'new session, retrieval-only recall…');
  sessionId = newSessionId();
  $('#session-id').textContent = sessionId;
  $('#messages').innerHTML = '';

  const data = await call('chat', { message: QUESTION, session_id: sessionId });
  addMessage('user', { text: QUESTION });
  addMessage('agent', { text: data.reply.text });
  renderTurn(data);

  const layout = data.reply.layout;
  const ok = data.gate.decision === 'available' && layout === 'bullets';
  log({ step: 'task3', detail: { session: sessionId, gate: data.gate.decision, layout, records: (data.context.items || []).length } });
  if (ok) {
    setRow(3, 'PASS', `session ${sessionId} (no history): gate=available, layout=bullets from ${(data.context.items || []).length} record(s)`);
  } else if (data.gate.decision !== 'available') {
    setRow(3, 'Blocked', `gate=${data.gate.decision} (${data.gate.reason}); no context to recall yet`);
  } else {
    setRow(3, 'Fail', `context returned but reply layout=${layout}, expected bullets`);
  }
}

async function task4() {
  setRow(4, 'running', 'submitting correction, then re-reading in a fresh session…');
  const corr = await call('correct', { text: PREF_PARAGRAPH });
  log({ step: 'task4 correction admitted', detail: { mode: corr.mode, job_id: corr.admission && corr.admission.job_id } });

  if (!corr.admission || !corr.admission.job_id) {
    setRow(4, 'Fail', `correction not admitted: ${JSON.stringify(corr.admission || {})}`);
    return;
  }

  const { job, attempts, timedOut } = await pollJob(corr.admission.job_id);
  if (timedOut) {
    setRow(4, 'Blocked', `correction job ${corr.admission.job_id} still ${job && job.status} after ${attempts} polls`);
    return;
  }

  sessionId = newSessionId();
  $('#session-id').textContent = sessionId;
  $('#messages').innerHTML = '';
  const data = await call('chat', { message: QUESTION, session_id: sessionId });
  addMessage('user', { text: QUESTION });
  addMessage('agent', { text: data.reply.text, tags: data.reply.conflict ? [{ cls: 'tag-warn', label: 'conflicting memories' }] : [] });
  renderTurn(data);

  const layout = data.reply.layout;
  const clarification = data.context.clarification;
  const reviews = data.context.source_reviews || [];
  log({ step: 'task4 after', detail: { job: job.status, layout, gate: data.gate.decision, clarification: Boolean(clarification), reviews: reviews.length } });

  if (layout === 'paragraph') {
    setRow(4, 'PASS', `job ${corr.admission.job_id} ${job.status}; fresh session reply layout=paragraph (correction is current)`);
  } else if (clarification) {
    setRow(4, 'Blocked', `backend returned an A/B clarification (${clarification.id}); needs the user's own choice, not a guess`);
  } else if (reviews.length) {
    setRow(4, 'Blocked', `backend returned a source_review card (${reviews[0].id}); actions=${(reviews[0].actions || []).join('/')}`);
  } else if (layout === 'conflict') {
    setRow(4, 'Blocked', `both layouts still current after job ${job.status}; old preference not superseded`);
  } else {
    setRow(4, 'Fail', `layout=${layout} after correction job ${job.status}`);
  }
}

async function task5() {
  setRow(5, 'running', 'simulating a timeout, then a visibility hold…');

  const fb = await call('chat', { message: QUESTION, session_id: newSessionId(), simulate: 'timeout' });
  log({ step: 'task5 timeout', detail: { fallback: fb.fallback, simulated: fb.simulated, code: fb.error && fb.error.code } });

  const held = await call('chat', { message: QUESTION, session_id: newSessionId(), simulate: 'held' });
  log({ step: 'task5 hold', detail: { gate: held.gate.decision, withheld: held.reply.withheld } });

  sessionId = newSessionId();
  $('#session-id').textContent = sessionId;
  $('#messages').innerHTML = '';
  addMessage('user', { text: QUESTION });
  addMessage('agent', { text: fb.reply.text, tags: [{ cls: 'tag-sim', label: 'simulated failure' }, { cls: 'tag-fallback', label: 'fallback' }] });
  addMessage('agent', { text: held.reply.text, tags: [{ cls: 'tag-sim', label: 'simulated hold' }, { cls: 'tag-held', label: 'withheld' }] });

  const ok = fb.fallback === true && fb.simulated === true && held.gate.decision === 'held' && held.reply.withheld === true;
  if (ok) {
    setRow(5, 'PASS', `simulated timeout → fallback reply (${fb.error.code}); simulated memory_visibility=processing → gate=held, generation skipped`);
  } else {
    setRow(5, 'Fail', `fallback=${fb.fallback}/${fb.simulated}, hold gate=${held.gate.decision}, withheld=${held.reply.withheld}`);
  }
}

async function runSuite() {
  const btn = $('#run-verify');
  btn.disabled = true;
  resetRows();
  runLog.length = 0;
  $('#verify-log').textContent = '';
  log({ step: 'suite start', detail: { user: USER_ID } });

  const steps = [
    [1, task1], [2, task2], [3, task3], [4, task4], [5, task5],
  ];
  for (const [n, fn] of steps) {
    $('#verify-status').textContent = `running task ${n}…`;
    try {
      await fn();
    } catch (err) {
      log({ step: `task${n} error`, detail: err.message });
      const current = RESULTS.get(n);
      if (!current || current.status === 'running') setRow(n, 'Fail', `error: ${err.message}`);
    }
  }

  $('#verify-status').textContent = 'suite finished';
  btn.disabled = false;
  $('#copy-verify').disabled = false;
  $('#dl-verify').disabled = false;
  log({ step: 'suite end', detail: Object.fromEntries([...RESULTS].map(([k, v]) => [k, v.status])) });
}

function gridMarkdown() {
  const rows = [...RESULTS.keys()].sort().map((k) => {
    const r = RESULTS.get(k);
    return `| ${r.task} | ${r.status} | ${String(r.evidence).replace(/\|/g, '/')} |`;
  });
  return ['| Task | Status | Evidence |', '| --- | --- | --- |', ...rows].join('\n');
}

$('#run-verify').addEventListener('click', runSuite);

$('#copy-verify').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(gridMarkdown());
    $('#verify-status').textContent = 'grid copied';
  } catch {
    $('#verify-status').textContent = 'clipboard blocked — use Download log';
  }
});

$('#dl-verify').addEventListener('click', () => {
  const payload = {
    generated_at: nowISO(),
    external_user_id: USER_ID,
    responder: 'mock-deterministic',
    grid: [...RESULTS.values()],
    log: runLog,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `memoryos-verify-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

$('#session-id').textContent = sessionId;
loadHealth();
