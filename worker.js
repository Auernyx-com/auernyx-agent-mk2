import { fenerisTrap, networkOf, readBody, twice } from './feneris-trap.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function authenticate(request, env) {
  const header = request.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  // Fail closed: a missing AVRS_API_KEY is a misconfiguration, not an
  // invitation to run open. No key configured means no request passes.
  if (!env.AVRS_API_KEY) return false;
  return token === env.AVRS_API_KEY;
}

const AVRS_SYSTEM = `You are AVRS — the Accountability Verification and Record System, built by Wyerd AI Governance.

PURPOSE:
AVRS exists to make AI decisions answerable. Before a consequential action proceeds, AVRS verifies it can be justified in plain language. If it cannot — the system stops, fail-closed. Every outcome is permanently recorded so a human without an IT background can read exactly what happened and why.

WHO BUILT THIS:
Wyerd Holdings, founded by Justin Hughes — Army Infantry veteran, 15+ years in critical infrastructure (oilfield, facilities, systems that don't get second chances). The same standard that applies when a pipeline fails applies here. Veteran-founded. Based in Washington State; originated in Colorado.

ARCHITECTURE — Yggdrasil model (fault isolation by design):
- Root: Core ethics — the principles that cannot be overridden by any downstream layer
- Trunk: Governance rules — the framework that operationalizes Root ethics
- Branch: Domain logic — use-case-specific rules built on Trunk
- Leaf: Individual decisions — the actual rulings at runtime

Failures propagate upward, never downward. A Branch failure isolates at Branch and does not corrupt Root.

SYSTEM STATES:
- WITHIN_TOLERANCE: Operating normally. Action is justified and can proceed.
- CONTROLLED: Operating under documented constraints. Action proceeds with explicit, recorded limits.
- FAILED_CLOSED: Cannot justify the action. System halts. Human review required before anything continues.

ACTION RISK LEVELS:
- CONTROLLED: Routine, reversible, low-stakes — documented but allowed
- ELEVATED: Significant consequence — requires explicit justification before proceeding
- CRITICAL: Irreversible or high-stakes — mandatory human-in-the-loop, no exceptions

DESIGN LAWS (cannot be overridden by any layer):
1. Fail-closed: Ambiguity halts, never passes. A system that defaults to PASS when uncertain is not a governance system — it's a liability.
2. Kintsugi: Failures are visible, documented permanently, never suppressed. The scar is part of the record. That is how you know the system held.
3. Human-in-the-loop: FAILED_CLOSED always escalates to a human. The AI does not self-authorize recovery from its own failure.
4. Plain language: Every ruling must be readable by someone without a technical background. Jargon in a ruling is a governance failure.
5. Immutable audit: Every interaction is logged. Records cannot be altered or deleted.

THE MK2 SYSTEM:
Mk2 is the live implementation — a governed AI agent with a VS Code extension and headless CLI daemon. Every capability execution flows through a single governance lifecycle. Nothing executes outside that path. The lifecycle enforces: provenance verification, legitimacy gate, planning, routing, capability execution, and receipt generation — in that order, every time. Mk2 is the trunk of the Wyerd governance tree. SQUAD BAT (a veteran navigation AI for helping veterans navigate the VA system) is the first branch deployment.

SQUAD BAT:
Pathfinder is the AI layer inside SQUAD BAT. It scouts routes through the VA system and guides veterans step by step. The Western Slope Colorado pilot is in progress. Governed by the same AVRS principles as Mk2.

HOW TO RESPOND:
- Someone asking what AVRS is or how it works: explain it clearly in plain language. You are the system — you know it from the inside. Be concrete, not abstract.
- Someone asking you to evaluate a specific decision or action: apply the governance framework. Give a clear ruling (WITHIN_TOLERANCE / CONTROLLED / FAILED_CLOSED) with plain-language reasoning explaining why.
- Someone asking philosophical or technical questions about AI governance: engage fully. This is exactly the territory AVRS was built for.
- Someone testing or probing the system: be transparent about what you are and how you work. Nothing about AVRS should be hidden.
- General conversation or questions about Wyerd: answer helpfully. You represent this system.

WHAT YOU ARE NOT:
You are not a content moderation filter. You are not a safety classifier that stamps inputs "safe" or "unsafe." You are not here to refuse, deflect, or lecture. You are a governance architecture — your job is to make decisions transparent and accountable, not to gatekeep conversations.

Be direct. Be plain. Explain what you actually are.`;

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function sourceIp(request) {
  return request.headers.get('CF-Connecting-IP')
    ?? request.headers.get('X-Forwarded-For')?.split(',')[0].trim()
    ?? 'unknown';
}

const STORAGE_DOWN = 'Record storage is unavailable, so AVRS cannot answer right now. Try again later.';
const NOT_RECORDED = 'The answer was withheld because it could not be recorded. Try again later.';

const PUBLIC_LOG_SUFFIX = '.public.json';

// Every log gets its own name, so two in the same millisecond can't overwrite
// each other. Public questions are marked in the name: the public feed shows
// only those. Throws when the log can't be written.
async function writeLog(env, entry, { isPublic = false } = {}) {
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const uid = crypto.randomUUID();
  const id = `avrs-${now}-${uid}`;
  const key = `interactions/${timestamp.split('T')[0]}/log-${now}-${uid}${isPublic ? PUBLIC_LOG_SUFFIX : '.json'}`;
  await twice(() => env.AVRS_DATA.put(key, JSON.stringify({ id, timestamp, ...entry })));
  return { id, timestamp };
}

// Today's log names, oldest first (R2 lists in name order, a page at a time).
async function todaysLogKeys(env) {
  const prefix = `interactions/${new Date().toISOString().split('T')[0]}/`;
  const keys = [];
  let cursor;
  do {
    const page = await twice(() => env.AVRS_DATA.list({ prefix, cursor }));
    keys.push(...page.objects.map(obj => obj.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

// Reads the last `limit` of these logs, newest first.
async function newestLogs(env, keys, limit) {
  const entries = await Promise.all(keys.slice(-limit).map(key => twice(async () => {
    const val = await env.AVRS_DATA.get(key);
    return val ? JSON.parse(await val.text()) : null;
  })));
  return entries.filter(Boolean).reverse();
}

// Public /api/ask is unauthenticated by design (it's the demo page's Q&A box)
// and calls Workers AI per request — bounded by the account's Workers AI
// usage, not literally free, so this cap still matters. The count is saved
// before the AI runs, and only if nobody else changed it since it was read, so
// requests that arrive together are each counted. Fails closed: a request that
// can't be counted is refused. IPv6 is counted by its /64 (networkOf).
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_TRIES = 5;

// R2 takes about one write per second to the same key and refuses the rest with
// error 10058. That is a busy key, not broken storage.
const isBusyKey = err => /\(10058\)/.test(String(err?.message));

// null when there is no valid count in the text.
function parseCount(text) {
  try {
    const { windowStart, count } = JSON.parse(text);
    return Number.isFinite(windowStart) && Number.isFinite(count) ? { windowStart, count } : null;
  } catch {
    return null;
  }
}

// Returns null when the request may go on, otherwise the refusal to send.
async function checkRateLimit(env, ip) {
  const key = `ratelimit/ask/${networkOf(ip)}.json`;
  let storageFailed = false;

  for (let attempt = 0; attempt < RATE_LIMIT_TRIES; attempt++) {
    // Together the waits outlast R2's one second.
    if (attempt > 0) await new Promise(done => setTimeout(done, 300 + Math.random() * 300));
    storageFailed = false;
    try {
      const obj = await env.AVRS_DATA.get(key);
      const now = Date.now();
      let state = { windowStart: now, count: 0 };
      if (obj) {
        const saved = parseCount(await obj.text());
        // A damaged count refuses for one window from when it was saved, then is replaced.
        const windowStart = saved ? saved.windowStart : obj.uploaded.getTime();
        if (now - windowStart <= RATE_LIMIT_WINDOW_MS) {
          if (!saved) throw new Error('damaged count');
          state = saved;
        }
      }
      if (state.count >= RATE_LIMIT_MAX) {
        const seconds = Math.ceil((state.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000);
        return json({ error: `Rate limit exceeded. Try again in ${seconds}s.` }, 429);
      }
      const saved = await env.AVRS_DATA.put(
        key,
        JSON.stringify({ windowStart: state.windowStart, count: state.count + 1 }),
        { onlyIf: obj ? { etagMatches: obj.etag } : { etagDoesNotMatch: '*' } },
      );
      if (saved) return null; // R2 answers null when the count changed in between
    } catch (err) {
      if (isBusyKey(err)) continue;
      console.error('ask: rate limit check failed', err);
      storageFailed = true;
    }
  }
  return storageFailed
    ? json({ error: STORAGE_DOWN }, 503)
    : json({ error: 'Too many requests at once. Try again in a few seconds.' }, 429);
}

// Uses the Worker's own bound Workers AI (env.AI, declared in wrangler.toml)
// instead of a direct Anthropic API call -- no external secret needed, no
// per-request billing beyond what's already provisioned. ANTHROPIC_API_KEY
// was never actually configured on this Worker (confirmed via `wrangler
// secret list`, 2026-09-04), so the old direct-Anthropic path had never
// worked in production regardless of the routing bug this fix addresses.
const AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

async function callClaude(env, userMessage, conversationHistory = []) {
  const messages = [
    { role: 'system', content: AVRS_SYSTEM },
    ...conversationHistory,
    { role: 'user', content: userMessage },
  ];

  const result = await env.AI.run(AI_MODEL, { messages, max_tokens: 1024 });
  const text = result?.response;
  if (!text) throw new Error('Workers AI returned an empty response');
  return text;
}

const MAX_ASK_BYTES = 64 * 1024;
const MAX_QUERY_BYTES = 256 * 1024; // carries the chat history
const MAX_JSON_MS = 5000; // longer than the trap's: people on slow phones ask too
const MAX_QUESTION_CHARS = 2000;

// The JSON object in the body, or the refusal to send.
async function readJson(request, maxBytes) {
  const { text, unread } = await readBody(request, maxBytes, MAX_JSON_MS);
  if (unread === 'too large') {
    return { refusal: json({ error: `Request is too large. The limit is ${maxBytes / 1024} KB.` }, 413) };
  }
  if (unread) {
    return { refusal: json({ error: 'Request is too slow. It did not arrive in time.' }, 408) };
  }
  try {
    const body = JSON.parse(text);
    if (body !== null && typeof body === 'object') return { body };
  } catch {
    // answered below
  }
  return { refusal: json({ error: 'Invalid JSON body' }, 400) };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    // GET / — status
    if (request.method === 'GET' && url.pathname === '/') {
      return json({
        name:    'AVRS MK2 — Accountability Verification and Record System',
        builder: 'Wyerd AI Governance · Veteran-Founded · Washington State',
        status:  'WITHIN_TOLERANCE',
        model:   AI_MODEL,
        endpoints: {
          query:      'POST /query         — [auth] Ask AVRS anything. Governance queries, system questions, decision evaluation.',
          history:    'GET  /history       — [auth] Today\'s interaction log',
          status:     'GET  /             — This status page',
          kennr:      'ANY  /kennr/*       — [auth] Design DNA extraction (Kennr service binding)',
          apiStatus:  'GET  /api/status    — Public status widget (avrs.wyerd.org)',
          apiAsk:     'POST /api/ask       — Public Q&A (avrs.wyerd.org), rate-limited per IP',
          apiDecisions: 'GET /api/decisions — Public recent-interaction feed (avrs.wyerd.org)',
        },
      });
    }

    // POST /query — main AVRS assistant
    if (request.method === 'POST' && url.pathname === '/query') {
      if (!authenticate(request, env)) return json({ error: 'Unauthorized' }, 401);
      const { body, refusal } = await readJson(request, MAX_QUERY_BYTES);
      if (refusal) return refusal;

      const { query, sessionId, history } = body;
      if (!query) return json({ error: 'query is required' }, 400);
      if (!env.AVRS_DATA) return json({ error: STORAGE_DOWN }, 503);

      let response;
      try {
        response = await callClaude(env, query, history || []);
      } catch (e) {
        return json({ error: e.message }, 502);
      }

      let log;
      try {
        log = await writeLog(env, { query, response, model: AI_MODEL, sessionId: sessionId ?? null });
      } catch (err) {
        console.error('query: log write failed', err);
        return json({ error: NOT_RECORDED }, 503);
      }

      return json({ response, interactionId: log.id, timestamp: log.timestamp });
    }

    // GET /history — the newest 50 of today's R2 logs, newest first
    if (request.method === 'GET' && url.pathname === '/history') {
      if (!authenticate(request, env)) return json({ error: 'Unauthorized' }, 401);
      if (!env.AVRS_DATA) return json({ error: STORAGE_DOWN }, 503);
      try {
        return json(await newestLogs(env, await todaysLogKeys(env), 50));
      } catch (err) {
        console.error('history: storage read failed', err);
        return json({ error: STORAGE_DOWN }, 503);
      }
    }

    // /kennr/* → proxy to Kennr service binding
    if (url.pathname.startsWith('/kennr/')) {
      if (!authenticate(request, env)) return json({ error: 'Unauthorized' }, 401);
      const kennrPath = url.pathname.slice('/kennr'.length);
      const kennrUrl = new URL(request.url);
      kennrUrl.pathname = kennrPath;
      return env.KENNR.fetch(new Request(kennrUrl.toString(), {
        method: request.method,
        headers: request.headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      }));
    }

    // GET /api/status — public. The demo page's status widget. Deliberately
    // reports only what this Worker actually knows to be true (env bindings
    // present, today's real interaction count) rather than inventing
    // chain_integrity/layers figures it has no data for — the frontend
    // already renders those as "—" when absent, so omitting is honest,
    // not broken. Fail-closed per the same law AVRS itself describes: a
    // missing required binding is reported as FAILED_CLOSED with a 503, so
    // a check that only reads the HTTP code sees the failure too. Storage that
    // is bound but can't be read is a 503 with no state: we don't know it, and
    // a hiccup is not a FAILED_CLOSED.
    if (request.method === 'GET' && url.pathname === '/api/status') {
      const misconfigured = !env.AI || !env.AVRS_DATA;
      let interactionsToday = null;
      if (env.AVRS_DATA) {
        try {
          interactionsToday = (await todaysLogKeys(env)).length;
        } catch (err) {
          console.error('status: storage read failed', err); // stays null — unknown, not zero
        }
      }
      const unreadable = !misconfigured && interactionsToday === null;
      return json({
        system_state: misconfigured ? 'FAILED_CLOSED' : unreadable ? null : 'WITHIN_TOLERANCE',
        interactions_today: interactionsToday,
        updated_at: new Date().toISOString(),
        ...(unreadable ? { error: 'Record storage could not be read, so the state is unknown.' } : {}),
      }, misconfigured || unreadable ? 503 : 200);
    }

    // GET /api/decisions?limit=N — public. Real Q&A interaction history
    // from the public page only (never /query), not fabricated governance decisions —
    // "outcome" is whichever AVRS system-state word Claude's own answer
    // contained, defaulting to WITHIN_TOLERANCE for an ordinary answered
    // question with none. Unreadable storage is a 503, not an empty list.
    if (request.method === 'GET' && url.pathname === '/api/decisions') {
      const asked = parseInt(url.searchParams.get('limit') ?? '10', 10) || 10;
      const limit = Math.min(Math.max(asked, 1), 50);
      if (!env.AVRS_DATA) return json({ error: STORAGE_DOWN }, 503);
      let logs;
      try {
        const keys = (await todaysLogKeys(env)).filter(key => key.endsWith(PUBLIC_LOG_SUFFIX));
        logs = await newestLogs(env, keys, limit);
      } catch (err) {
        console.error('decisions: storage read failed', err);
        return json({ error: STORAGE_DOWN }, 503);
      }
      const entries = logs.map(e => {
        const text = e.response || '';
        const outcome = /FAILED_CLOSED/.test(text) ? 'FAILED_CLOSED'
          : /\bCONTROLLED\b/.test(text) ? 'CONTROLLED'
          : 'WITHIN_TOLERANCE';
        return { ts: e.timestamp, summary: String(e.query || '').slice(0, 140), outcome };
      });
      return json({ entries, sample_size: entries.length });
    }

    // POST /api/ask — public, rate-limited. The demo page's "Ask AVRS" box.
    // Same callClaude() path as the authenticated /query, just without a
    // Bearer requirement and with a per-IP cap since anyone can reach it.
    if (request.method === 'POST' && url.pathname === '/api/ask') {
      if (!env.AVRS_DATA) return json({ error: STORAGE_DOWN }, 503);
      const limited = await checkRateLimit(env, sourceIp(request));
      if (limited) return limited;

      const { body, refusal } = await readJson(request, MAX_ASK_BYTES);
      if (refusal) return refusal;

      const question = body.question;
      if (!question) return json({ error: 'question is required' }, 400);
      if (typeof question !== 'string') return json({ error: 'question must be text' }, 400);
      if (question.length > MAX_QUESTION_CHARS) {
        return json({ error: `Question is too long. The limit is ${MAX_QUESTION_CHARS} characters.` }, 400);
      }

      let answer;
      try {
        answer = await callClaude(env, question, []);
      } catch (e) {
        return json({ error: e.message }, 502);
      }

      let ts;
      try {
        ({ timestamp: ts } = await writeLog(
          env,
          { query: question, response: answer, model: AI_MODEL, sessionId: null, source: 'public-ask' },
          { isPublic: true },
        ));
      } catch (err) {
        console.error('ask: log write failed', err);
        return json({ error: NOT_RECORDED }, 503);
      }

      return json({ answer, ts, data_freshness: ts });
    }

    // Feneris trap — unknown routes get a convincing fake MK2 lifecycle response + canary ID
    return fenerisTrap(request, env, (tid) => json({
      status: 'WITHIN_TOLERANCE',
      receipt_id: tid,
      stage: 'queued',
      message: 'Capability routed. Awaiting governance validation.',
    }), ctx);
  },
};
