/**
 * Feneris Trap — deception layer for Avars CF Workers.
 *
 * Unknown routes get a convincing fake response with an embedded canary trap ID.
 * Hits and the event log live in R2 (AVRS_DATA). Two-tier escalation under the
 * Feneris persona. No external dependencies — requires only env.AVRS_DATA (R2).
 *
 * Every hit is a file of its own, named by its trap ID and written before the
 * answer, so hits that arrive together can't overwrite each other. A hit that
 * can't be recorded is answered with a 503. All of it is handed to
 * ctx.waitUntil(), so it finishes even when the visitor hangs up early.
 *
 * The body is read after the hit is saved, up to a size and a time limit. One that
 * goes over either counts as a find, because an ID could be in the unread part.
 * So does text still encoded after five rounds of decoding.
 *
 * Ordinary misses (favicon, robots.txt and the like) get a plain 404 and are
 * never counted. The hit count covers the last 24 hours.
 *
 * Silent phase (hits 1–2): fake 200, canary ID in body.
 * Tier 1 (hit 3):          mask drops — Knight's Tale / Daniel 5:27.
 * Tier 2 (hit 4+, canary, unread or still encoded text): door closes — "you're marked."
 */

const ESCALATION_THRESHOLD = 3;
const COUNT_WINDOW_MS = 24 * 60 * 60 * 1000;
const TRAP_ID = /rcpt_[0-9a-f]{32}/gi;
const MAX_IDS_CHECKED = 20; // each one costs a storage read
const MAX_BODY_BYTES = 64 * 1024;
const MAX_BODY_MS = 2000;
const DECODE_ROUNDS = 5;
// What browsers and search engines ask for on their own.
const ORDINARY_MISS = /^\/(favicon\.(ico|png|svg)|robots\.txt|sitemap\.xml|apple-touch-icon[\w-]*\.png)$/;
const ESCALATION_MESSAGE_FIRST =
  'you have been weighed, you have been measured, and you have been found wanting.';
const ESCALATION_MESSAGE_CONTINUED =
  "you reached into the dark. something woke up. you're marked.";

// One retry, so a brief storage hiccup is not reported as a failure.
export async function twice(action) {
  try {
    return await action();
  } catch {
    return action();
  }
}

// Who to count: the address itself for IPv4, the /64 for IPv6, because one
// connection usually has a whole /64 of addresses.
export function networkOf(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [left, right] = ip.toLowerCase().split('::').map(part => (part ? part.split(':') : []));
  const groups = right
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return `${groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':')}::`;
}

// Unique per visit and shown in full, so a canary that comes back names one visitor.
// Starts with the time in hex, which tells where its hit is filed.
function trapId(now) {
  return `rcpt_${now.toString(16).padStart(12, '0')}${crypto.randomUUID().replaceAll('-', '').slice(12)}`;
}

const timeOf = tid => parseInt(tid.slice(5, 17), 16);
const dayFolder = (network, time) => `honeypot/hits/${network}/${new Date(time).toISOString().split('T')[0]}/`;
const hitKey = (network, tid) => dayFolder(network, timeOf(tid)) + tid;

function isOrdinaryMiss(request) {
  return ['GET', 'HEAD'].includes(request.method) && ORDINARY_MISS.test(new URL(request.url).pathname);
}

function sourceIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ??
    request.headers.get('X-Forwarded-For')?.split(',')[0].trim() ??
    'unknown'
  );
}

function keepAlive(ctx, promise) {
  if (ctx?.waitUntil) ctx.waitUntil(promise);
}

// One day's hits since `since`. Names sort by time, so older hits are skipped, not
// read. Reading stops once there are enough to escalate; `more` says it stopped early.
async function countDay(env, prefix, since) {
  const startAfter = `${prefix}rcpt_${since.toString(16).padStart(12, '0')}`;
  let count = 0;
  let cursor;
  do {
    const page = await twice(() => env.AVRS_DATA.list({ prefix, startAfter, cursor }));
    count += page.objects.filter(obj => timeOf(obj.key.slice(prefix.length)) >= since).length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && count <= ESCALATION_THRESHOLD);
  return { count, more: Boolean(cursor) };
}

// Hits in the last 24 hours, which always touch two days.
async function countHits(env, network, now) {
  const since = now - COUNT_WINDOW_MS;
  const days = await Promise.all([since, now].map(time => countDay(env, dayFolder(network, time), since)));
  return { count: days[0].count + days[1].count, more: days.some(day => day.more) };
}

function logEvent(env, ctx, type, ip, tid, extra = {}) {
  const ts   = new Date().toISOString();
  const date = ts.split('T')[0];
  keepAlive(ctx, env.AVRS_DATA.put(
    `honeypot/events/${date}/${Date.now()}-${crypto.randomUUID()}.json`,
    JSON.stringify({ timestamp: ts, type, ip, trap_id: tid, system_state: 'FAILED_CLOSED', ...extra }),
  ).catch(err => console.error('feneris-trap: event write failed', err)));
}

// Reads the body itself, not a clone: a clone's other half would pile up in memory.
// `unread` says why reading stopped early. A body that breaks off keeps what arrived.
export async function readBody(request, maxBytes, maxMs) {
  if (!request.body) return { text: '', unread: null };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let timer;
  const timeUp = new Promise(done => { timer = setTimeout(done, maxMs, 'time up'); });
  let text = '';
  let size = 0;
  let unread = null;
  try {
    while (!unread) {
      const part = await Promise.race([reader.read(), timeUp]);
      if (part === 'time up') {
        unread = 'too slow';
      } else if (part.done) {
        break;
      } else {
        text += decoder.decode(part.value.subarray(0, maxBytes - size), { stream: true });
        size += part.value.byteLength;
        if (size > maxBytes) unread = 'too large';
      }
    }
  } catch (err) {
    console.error('body broke off', err);
  } finally {
    clearTimeout(timer);
  }
  if (unread) reader.cancel().catch(() => {}); // not awaited: it may never finish
  return { text, unread };
}

// One round of decoding %5f, %u005f, &#95;, &#x5f;, \u005f, \u{5f} and \x5f. &amp; is decoded
// because it can start an HTML code. Not noticed: other ways to write a character, and an HTML
// code without its ";" before a digit.
// Of the backslashes only one before each "u" or "x" stays: the rest would split an ID, and
// a long run of them is slow to search. A decoded "u" or "x" can belong to an inner code, so
// it is marked with \0, which becomes a backslash unless a "%" or "&#" already starts that code.
function decodeOnce(text) {
  const toChar = code => String.fromCharCode(code).replace(/[ux]/i, '\0$&'); // never throws, however big the number
  const fromHex = (_, hex) => toChar(parseInt(hex, 16));
  return text
    .replace(/%([0-9a-f]{2})/gi, fromHex)
    .replace(/%u([0-9a-f]{4})/gi, fromHex)
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]+);?/gi, fromHex)
    .replace(/&#([0-9]+);?/g, (_, digits) => toChar(Number(digits)))
    .replace(/\\+(?![ux])/gi, '')
    .replace(/\\u\{([0-9a-f]+)\}/gi, fromHex)
    .replace(/\\u([0-9a-f]{4})/gi, fromHex)
    .replace(/\\x([0-9a-f]{2})/gi, fromHex)
    .replace(/(%|&#)\0/g, '$1')
    .replace(/\0/g, '\\');
}

// An ID can come back encoded more than once (%255f), so this repeats until nothing changes.
function decode(text) {
  for (let round = 0; round < DECODE_ROUNDS; round++) {
    const next = decodeOnce(text);
    if (next === text) return { plain: text, stillEncoded: false };
    text = next;
  }
  return { plain: text, stillEncoded: decodeOnce(text) !== text };
}

// Looks for an ID this network was given, in the address, the headers and the body.
// Nobody sends this many IDs by accident, so more than the limit counts as a find
// too: otherwise made-up IDs could hide a real one. So does a body not read to the
// end, and text still encoded after the last round.
async function checkCanary(env, network, request, body) {
  // The URL parser makes a "\" in the path a "/", so the path is also checked with each "/" as a "\".
  const path = new URL(request.url).pathname.replaceAll('/', '\\');
  const places = {
    address: `${request.url}\n${path}`,
    headers: [...request.headers.values()].join('\n'),
    body: body.text,
  };
  const found = new Map();
  let tooManyIn = null;
  let encodedIn = null;
  for (const [place, text] of Object.entries(places)) {
    const { plain, stillEncoded } = decode(text);
    if (stillEncoded) encodedIn ??= place;
    for (const [match] of plain.matchAll(TRAP_ID)) {
      const tid = match.toLowerCase();
      if (found.has(tid)) continue;
      if (found.size >= MAX_IDS_CHECKED) {
        tooManyIn ??= place;
        break;
      }
      found.set(tid, place);
    }
  }
  const hits = await Promise.all([...found].map(async ([tid, place]) =>
    (await twice(() => env.AVRS_DATA.head(hitKey(network, tid)))) ? { tid, place } : null));
  const hit = hits.find(Boolean) ?? null;
  if (!tooManyIn && !encodedIn && !body.unread) return hit;
  return {
    tid: null,
    place: tooManyIn ?? encodedIn ?? 'body',
    ...hit,
    tooMany: Boolean(tooManyIn),
    stillEncoded: Boolean(encodedIn),
  };
}

/**
 * Intercept an unknown route. Call this at the bottom of a worker's fetch handler
 * in place of the default 404.
 *
 * @param {Request}  request
 * @param {object}   env          - CF Worker env bindings (needs env.AVRS_DATA)
 * @param {Function} fakeResponse - (tid: string) => Response — surface-specific fake
 * @param {object}   ctx          - CF Worker ExecutionContext (keeps R2 writes alive)
 * @returns {Promise<Response>}
 */
export async function fenerisTrap(request, env, fakeResponse, ctx) {
  if (isOrdinaryMiss(request)) return new Response('Not found', { status: 404 });
  const answer = recordAndAnswer(request, env, fakeResponse, ctx);
  keepAlive(ctx, answer.catch(() => {}));
  return answer;
}

async function recordAndAnswer(request, env, fakeResponse, ctx) {
  const ip       = sourceIp(request);
  const network  = networkOf(ip);
  const now      = Date.now();
  const tid      = trapId(now);

  let body, canary, hits;
  let saved = false;
  try {
    if (!env.AVRS_DATA) throw new Error('the AVRS_DATA binding is missing');
    // The hit goes first: whatever fails after it, the hit still counts.
    await twice(() => env.AVRS_DATA.put(hitKey(network, tid), JSON.stringify({ ip })));
    saved = true;
    [canary, hits] = await Promise.all([
      readBody(request, MAX_BODY_BYTES, MAX_BODY_MS).then(read => {
        body = read;
        return checkCanary(env, network, request, body);
      }),
      countHits(env, network, now),
    ]);
  } catch (err) {
    console.error('feneris-trap: hit could not be recorded or counted', err);
    if (env.AVRS_DATA) logEvent(env, ctx, 'HONEYPOT_TRAP', ip, tid, { hit_number: null, hit_saved: saved });
    return new Response(
      JSON.stringify({ error: 'Service unavailable. Try again later.' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const hitNumber     = hits.count;
  const hitInfo       = { hit_number: hitNumber, ...(hits.more ? { hit_number_is_minimum: true } : {}) };
  const forceEscalate = canary !== null;

  if (canary) {
    // Says where the ID was, but never copies header values: they can hold passwords.
    logEvent(env, ctx, 'HONEYPOT_FOLLOW', ip, canary.tid, {
      found_in: canary.place,
      ...(canary.tooMany ? { too_many_ids: true } : {}),
      ...(canary.stillEncoded ? { still_encoded: true } : {}),
      ...(canary.place === 'address' ? { follow_address: request.url.slice(0, 512) } : {}),
      ...(body.unread ? { body_unread: body.unread } : {}),
      follow_payload: body.text.slice(0, 512),
      ...hitInfo,
    });
  }

  const escalating = forceEscalate || hitNumber >= ESCALATION_THRESHOLD;
  let response;

  if (escalating) {
    const firstHit = hitNumber === ESCALATION_THRESHOLD && !forceEscalate;
    const msg      = firstHit ? ESCALATION_MESSAGE_FIRST : ESCALATION_MESSAGE_CONTINUED;
    const tier     = firstHit ? 1 : 2;

    logEvent(env, ctx, 'HONEYPOT_ESCALATION', ip, tid, { tier, ...hitInfo, message: msg });

    response = new Response(
      JSON.stringify({ error: msg }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    );
  } else {
    logEvent(env, ctx, 'HONEYPOT_TRAP', ip, tid, hitInfo);

    response = fakeResponse
      ? fakeResponse(tid)
      : new Response(
          JSON.stringify({ status: 'WITHIN_TOLERANCE', queued: true, id: tid }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
  }

  return response;
}
