import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

// Runs worker.js (an ES module) in its own folder and process, with a fake AI and
// a fake R2 bucket that honours onlyIf, lists in pages, and can be told to fail or
// to take only one write per second to the same key, as R2 does.
const repo = path.resolve(__dirname, "..", "..");

const PRELUDE = `
import worker from "./worker.js";
const day = new Date().toISOString().slice(0, 10);
const tick = () => new Promise(done => setTimeout(done, 1));
function bucket(fail = () => false, { oneWritePerSecond = false } = {}) {
  const files = new Map();
  let version = 0;
  const check = async (op, key) => { await tick(); if (fail(op, key)) throw new Error("fake storage failure"); };
  return {
    files,
    seed(key, value, uploaded = new Date()) { files.set(key, { value: JSON.stringify(value), etag: String(++version), uploaded }); },
    async get(key) {
      await check("get", key);
      const file = files.get(key);
      return file ? { etag: file.etag, uploaded: file.uploaded, text: async () => file.value } : null;
    },
    async head(key) { await check("head", key); return files.has(key) ? { key } : null; },
    async put(key, value, { onlyIf } = {}) {
      await check("put", key);
      const old = files.get(key);
      if (onlyIf?.etagMatches && old?.etag !== onlyIf.etagMatches) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && old) return null;
      if (oneWritePerSecond && old && Date.now() - old.uploaded < 1000) {
        throw new Error("put: Reduce your concurrent request rate for the same object. (10058)");
      }
      files.set(key, { value, etag: String(++version), uploaded: new Date() });
      return { key };
    },
    async list({ prefix, cursor, startAfter = "" }) {
      lists++;
      await check("list", prefix);
      const keys = [...files.keys()].filter(key => key.startsWith(prefix) && key > startAfter).sort();
      const from = Number(cursor ?? 0);
      const truncated = from + 25 < keys.length;
      return { objects: keys.slice(from, from + 25).map(key => ({ key })), truncated, ...(truncated ? { cursor: String(from + 25) } : {}) };
    },
  };
}
let aiCalls = 0, lists = 0;
const AI = { run: async () => { aiCalls++; await tick(); return { response: "an answer" }; } };
const make = AVRS_DATA => ({ AI, AVRS_DATA, AVRS_API_KEY: "key" });
async function call(env, url, { method = "GET", body, ip = "192.0.2.1", login = false, extra = {} } = {}) {
  const jobs = [];
  const headers = { "CF-Connecting-IP": ip, ...(login ? { Authorization: "Bearer key" } : {}), ...extra };
  const request = new Request("https://worker.test" + url, { method, headers, body: body && JSON.stringify(body) });
  const res = await worker.fetch(request, env, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, cors: res.headers.get("Access-Control-Allow-Origin") };
}
const ask = (env, ip, question = "public question") => call(env, "/api/ask", { method: "POST", body: { question }, ip });
const query = env => call(env, "/query", { method: "POST", body: { query: "private question" }, login: true });
const many = (n, make) => Promise.all(Array.from({ length: n }, (_, i) => make(i)));
const logs = b => [...b.files.keys()].filter(key => key.startsWith("interactions/"));
const print = value => console.log(JSON.stringify(value));
`;

function run(script: string): any {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-public-"));
  try {
    for (const file of ["worker.js", "feneris-trap.js"]) fs.copyFileSync(path.join(repo, file), path.join(dir, file));
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, "run.js"), PRELUDE + script);
    const result = spawnSync(process.execPath, ["run.js"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the public feed shows public questions only, and private ones don't use up the limit", () => {
  const feed = run(`
    const env = make(bucket());
    await ask(env, "192.0.2.1");
    for (let i = 0; i < 3; i++) { await tick(); await query(env); }
    print(await call(env, "/api/decisions?limit=2"));`);
  assert.equal(feed.status, 200);
  assert.deepEqual(feed.body.entries.map((e: any) => e.summary), ["public question"]);
});

test("the public feed never reads more logs than asked for", () => {
  const sizes = run(`
    const env = make(bucket());
    await many(4, i => ask(env, "192.0.2." + i));
    const sizes = [];
    for (const limit of ["-1", "2", "0"]) sizes.push((await call(env, "/api/decisions?limit=" + limit)).body.entries.length);
    print(sizes);`);
  assert.deepEqual(sizes, [1, 2, 4]);
});

test("the public feed answers 503 when storage is missing or can't be read", () => {
  const answers = run(`
    print([await call(make(undefined), "/api/decisions"), await call(make(bucket(op => op === "list")), "/api/decisions")]);`);
  for (const answer of answers) {
    assert.equal(answer.status, 503);
    assert.equal(answer.cors, "*");
    assert.ok(answer.body.error);
  }
});

test("questions sent at once can't pass the limit", () => {
  const result = run(`
    const b = bucket();
    const answers = await many(40, () => ask(make(b), "192.0.2.1"));
    print({ codes: answers.map(a => a.status), aiCalls, logs: logs(b).length });`);
  const allowed = result.codes.filter((code: number) => code === 200).length;
  assert.ok(allowed >= 1 && allowed <= 5, `${allowed} allowed`);
  assert.equal(result.aiCalls, allowed);
  assert.equal(result.logs, allowed);
  assert.ok(result.codes.every((code: number) => code === 200 || code === 429));
});

test("one after another: five questions pass, the sixth waits, and a new window starts fresh", () => {
  const codes = run(`
    const b = bucket();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await ask(make(b), "192.0.2.1")).status);
    codes.push((await ask(make(b), "192.0.2.2")).status);
    b.seed("ratelimit/ask/192.0.2.1.json", { windowStart: Date.now() - 11 * 60 * 1000, count: 5 });
    codes.push((await ask(make(b), "192.0.2.1")).status);
    print(codes);`);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 200, 200]);
});

test("questions in the same second are not told that storage is down", () => {
  const codes = run(`
    const b = bucket(undefined, { oneWritePerSecond: true });
    const two = await many(2, () => ask(make(b), "192.0.2.1"));
    const burst = await many(20, () => ask(make(b), "192.0.2.2"));
    print({ two: two.map(a => a.status), burst: burst.map(a => a.status) });`);
  assert.deepEqual(codes.two, [200, 200]);
  assert.ok(codes.burst.every((code: number) => code === 200 || code === 429), String(codes.burst));
  assert.ok(codes.burst.filter((code: number) => code === 200).length <= 5);
});

test("a damaged count is replaced once its window is over", () => {
  const result = run(`
    const b = bucket();
    b.seed("ratelimit/ask/192.0.2.1.json", "damaged", new Date(Date.now() - 11 * 60 * 1000));
    const status = (await ask(make(b), "192.0.2.1")).status;
    print({ status, count: JSON.parse(b.files.get("ratelimit/ask/192.0.2.1.json").value).count });`);
  assert.deepEqual(result, { status: 200, count: 1 });
});

for (const [name, setup] of [
  ["storage is missing", "const b = undefined;"],
  ["the count can't be read", 'const b = bucket((op, key) => op === "get" && key.startsWith("ratelimit/"));'],
  ["the count can't be saved", 'const b = bucket((op, key) => op === "put" && key.startsWith("ratelimit/"));'],
  ["the count is damaged", 'const b = bucket(); b.seed("ratelimit/ask/192.0.2.1.json", { count: "x" });'],
]) {
  test(`the Ask box answers 503 without calling the AI when ${name}`, () => {
    const result = run(`${setup} print({ answer: await ask(make(b), "192.0.2.1"), aiCalls });`);
    assert.equal(result.answer.status, 503);
    assert.equal(result.answer.cors, "*");
    assert.equal(result.aiCalls, 0);
  });
}

test("/query answers 503 without calling the AI when storage is missing", () => {
  const result = run(`print({ answer: await query(make(undefined)), aiCalls });`);
  assert.equal(result.answer.status, 503);
  assert.equal(result.aiCalls, 0);
});

test("every question keeps its own log, even in the same millisecond", () => {
  const count = run(`
    const b = bucket();
    Date.now = () => 1800000000000;
    await many(20, i => ask(make(b), "192.0.2." + i));
    await many(20, () => query(make(b)));
    print(logs(b).length);`);
  assert.equal(count, 40);
});

test("an answer that can't be recorded is withheld", () => {
  const answers = run(`
    const env = make(bucket((op, key) => op === "put" && key.startsWith("interactions/")));
    print([await ask(env, "192.0.2.1"), await query(env)]);`);
  for (const answer of answers) {
    assert.equal(answer.status, 503);
    assert.match(answer.body.error, /could not be recorded/);
    assert.doesNotMatch(JSON.stringify(answer.body), /an answer/);
  }
});

test("one failed log write is tried again", () => {
  const status = run(`
    let failures = 1;
    const env = make(bucket((op, key) => op === "put" && key.startsWith("interactions/") && failures-- > 0));
    print((await ask(env, "192.0.2.1")).status);`);
  assert.equal(status, 200);
});

test("/history gives the newest 50, newest first", () => {
  const ids = run(`
    const b = bucket();
    for (let i = 1; i <= 60; i++) b.seed("interactions/" + day + "/log-" + (1000 + i) + ".json", { id: i });
    print((await call(make(b), "/history", { login: true })).body.map(e => e.id));`);
  assert.equal(ids.length, 50);
  assert.equal(ids[0], 60);
  assert.equal(ids[49], 11);
});

test("status is a 503 with no state when storage can't be read, and one hiccup is forgiven", () => {
  const [down, hiccup] = run(`
    let failures = 1;
    print([
      await call(make(bucket(op => op === "list")), "/api/status"),
      await call(make(bucket(op => op === "list" && failures-- > 0)), "/api/status"),
    ]);`);
  assert.equal(down.status, 503);
  assert.equal(down.body.system_state, null);
  assert.equal(down.body.interactions_today, null);
  assert.equal(down.cors, "*");
  assert.equal(hiccup.status, 200);
  assert.equal(hiccup.body.system_state, "WITHIN_TOLERANCE");
});

test("the public text says Washington State, and the AI also knows the Colorado origin", () => {
  const builder = run(`print((await call(make(bucket()), "/")).body.builder);`);
  assert.match(builder, /Washington State/);
  assert.doesNotMatch(builder, /Colorado/);
  const source = fs.readFileSync(path.join(repo, "worker.js"), "utf8");
  assert.match(source, /Based in Washington State; originated in Colorado\./);
  assert.match(source, /The Western Slope Colorado pilot is in progress\./);
});

test("each visitor to the trap gets an ID of their own, and only the full ID counts as theirs", () => {
  const result = run(`
    const env = make(bucket());
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await call(env, "/nope", { ip: "192.0.2." + i })).body.receipt_id);
    const send = (ip, id) => call(env, "/nope", { method: "POST", body: { id }, ip });
    print({ ids, other: (await send("192.0.2.0", ids[1])).status, own: (await send("192.0.2.1", ids[1])).status });`);
  assert.equal(new Set(result.ids).size, 3);
  for (const id of result.ids) assert.doesNotMatch(id, /trap/i);
  assert.equal(result.other, 200);
  assert.equal(result.own, 403);
});

test("ordinary misses get a plain 404 and are never counted", () => {
  const result = run(`
    const b = bucket();
    const codes = [];
    for (const url of ["/favicon.ico", "/robots.txt", "/sitemap.xml", "/apple-touch-icon-precomposed.png"]) codes.push((await call(make(b), url)).status);
    print({ codes, stored: b.files.size, unknown: (await call(make(b), "/nope")).status, posted: (await call(make(b), "/robots.txt", { method: "POST", body: {} })).body.receipt_id });`);
  assert.deepEqual(result.codes, [404, 404, 404, 404]);
  assert.equal(result.stored, 0);
  assert.equal(result.unknown, 200);
  assert.ok(result.posted);
});

test("the trap still closes on the third hit, and counts the last 24 hours", () => {
  const codes = run(`
    const env = make(bucket());
    const codes = [];
    const hit = async () => codes.push((await call(env, "/nope")).status);
    for (let i = 0; i < 4; i++) await hit();
    const real = Date.now;
    Date.now = () => real() + 23 * 60 * 60 * 1000; await hit();
    Date.now = () => real() + 48 * 60 * 60 * 1000; await hit();
    print(codes);`);
  assert.deepEqual(codes, [200, 200, 403, 403, 403, 200]);
});

test("one IPv6 connection shares one Ask limit, and its neighbours have their own", () => {
  const result = run(`
    const env = make(bucket());
    const status = async ip => (await ask(env, ip)).status;
    const same = [];
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:DB8:1:2:a:b:c:d", "2001:0db8:0001:0002::9", "2001:db8:1:2:ffff::", "2001:db8:1:2::3"]) same.push(await status(ip));
    const short = [];
    for (let i = 1; i <= 6; i++) short.push(await status("2001:db8::" + i));
    print({ same, short, neighbour: await status("2001:db8:1:3::1"), mapped: [await status("::ffff:192.0.2.1"), await status("::ffff:192.0.2.2")] });`);
  assert.deepEqual(result.same, [200, 200, 200, 200, 200, 429]);
  assert.deepEqual(result.short, [200, 200, 200, 200, 200, 429]);
  assert.equal(result.neighbour, 200);
  assert.deepEqual(result.mapped, [200, 200]);
});

test("the trap counts one IPv6 connection as one visitor, and logs the exact address", () => {
  const result = run(`
    const b = bucket();
    const codes = [];
    for (let i = 1; i <= 3; i++) codes.push((await call(make(b), "/nope", { ip: "2001:db8:1:2::" + i })).status);
    const ips = [...b.files].filter(([key]) => key.startsWith("honeypot/events/")).map(([, file]) => JSON.parse(file.value).ip);
    print({ codes, ips: ips.sort() });`);
  assert.deepEqual(result.codes, [200, 200, 403]);
  assert.deepEqual(result.ips, ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2::3"]);
});

test("trap hits that arrive together are each counted, and every ID is remembered", () => {
  const result = run(`
    const b = bucket();
    const answers = await many(20, () => call(make(b), "/nope"));
    const hits = [...b.files.keys()].filter(key => key.startsWith("honeypot/hits/"));
    const next = (await call(make(b), "/nope")).status;
    const real = Date.now;
    Date.now = () => real() + 48 * 60 * 60 * 1000;
    const seen = [];
    for (const key of hits) seen.push((await call(make(b), "/nope", { method: "POST", body: { id: key.split("/").pop() } })).status);
    print({ answered: answers.length, hits: hits.length, next, seen });`);
  assert.equal(result.hits, 20);
  assert.equal(result.next, 403);
  assert.ok(result.seen.every((code: number) => code === 403), String(result.seen));
});

test("a day with too many trap hits to list at once stays closed", () => {
  const result = run(`
    const b = bucket();
    await many(30, () => call(make(b), "/nope"));
    const before = new Set(b.files.keys());
    const status = (await call(make(b), "/nope")).status;
    const event = [...b.files].find(([key]) => !before.has(key) && key.startsWith("honeypot/events/"))[1];
    print({ status, event: JSON.parse(event.value) });`);
  assert.equal(result.status, 403);
  assert.equal(result.event.hit_number_is_minimum, true);
});

test("a trap ID is noticed in the address, the headers and the body, and header values are not logged", () => {
  const results = run(`
    const results = [];
    for (const place of ["address", "query", "encoded", "headers", "body", "encoded body"]) {
      const b = bucket();
      const id = (await call(make(b), "/nope")).body.receipt_id;
      const [url, options] = {
        address: ["/receipts/" + id, {}],
        query: ["/nope?id=" + id.toUpperCase(), {}],
        encoded: ["/receipts/" + id.replace("_", "%5F"), {}],
        headers: ["/nope", { extra: { "X-Receipt": id, "X-Secret": "hunter2" } }],
        body: ["/nope", { method: "POST", body: { id } }],
        "encoded body": ["/nope", { method: "POST", body: { id: id.replace("_", "%5F") } }],
      }[place];
      const status = (await call(make(b), url, options)).status;
      const text = [...b.files.values()].map(file => file.value).join("");
      const follow = [...b.files.values()].map(file => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
      results.push({ status, found: follow?.found_in, same: follow?.trap_id === id, leaked: text.includes("hunter2") });
    }
    print(results);`);
  assert.deepEqual(results.map((r: any) => r.found), ["address", "address", "address", "headers", "body", "body"]);
  for (const r of results) {
    assert.equal(r.status, 403);
    assert.equal(r.same, true);
    assert.equal(r.leaked, false);
  }
});

test("/history and the trap answer 503 when storage is missing or fails", () => {
  const answers = run(`
    const answers = [];
    for (const b of [undefined, bucket(() => true)]) {
      answers.push(await call(make(b), "/history", { login: true }), await call(make(b), "/nope"));
    }
    print(answers);`);
  for (const answer of answers) {
    assert.equal(answer.status, 503);
    assert.ok(answer.body.error);
  }
});

test("made-up trap IDs can't hide a real one", () => {
  const result = run(`
    const b = bucket();
    const id = (await call(make(b), "/nope")).body.receipt_id;
    const fakes = Array.from({ length: 20 }, () => "rcpt_" + crypto.randomUUID().replaceAll("-", ""));
    const status = (await call(make(b), "/nope", { method: "POST", body: [...fakes, id] })).status;
    const follow = [...b.files.values()].map(file => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
    print({ status, tooMany: follow?.too_many_ids });`);
  assert.deepEqual(result, { status: 403, tooMany: true });
});

// Posts a body in 16 KB pieces and reports how much was read, and how much of it
// before the hit was saved. With `stall` the body never ends.
const SEND_PIECES = `
async function sendPieces(b, bytes, { stall = false, start = "" } = {}) {
  let sent = 0, sentAtSave = null;
  const put = b.put;
  b.put = (key, ...rest) => { if (key.includes("/hits/")) sentAtSave ??= sent; return put(key, ...rest); };
  const body = new ReadableStream({
    pull(out) {
      if (sent >= bytes) return stall ? new Promise(() => {}) : out.close();
      const piece = new Uint8Array(Math.min(16384, bytes - sent)).fill(97);
      if (!sent) piece.set(new TextEncoder().encode(start));
      sent += piece.length;
      out.enqueue(piece);
    },
  }, { highWaterMark: 0 });
  const jobs = [];
  const headers = { "CF-Connecting-IP": "192.0.2.1" };
  const request = new Request("https://worker.test/nope", { method: "POST", headers, body, duplex: "half" });
  const { status } = await worker.fetch(request, make(b), { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  b.put = put;
  const follow = [...b.files.values()].map(file => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
  return { status, sent, sentAtSave, unread: follow?.body_unread, trapId: follow?.trap_id, kept: follow?.follow_payload.length };
}
`;

test("a too-large trap body: the hit is saved first, reading stops, and the door closes", () => {
  const result = run(`${SEND_PIECES} print(await sendPieces(bucket(), 1024 * 1024));`);
  assert.equal(result.sentAtSave, 0);
  assert.ok(result.sent <= 96 * 1024, `read ${result.sent} bytes`);
  assert.deepEqual([result.status, result.unread, result.trapId, result.kept], [403, "too large", null, 512]);
});

test("a trap body that never ends: the hit is saved first, and the door closes in time", () => {
  const result = run(`${SEND_PIECES}
    const from = performance.now();
    const answer = await sendPieces(bucket(), 1024, { stall: true });
    print({ ...answer, ms: performance.now() - from });
    process.exit(0);`);
  assert.equal(result.sentAtSave, 0);
  assert.ok(result.ms < 10000, `took ${result.ms} ms`);
  assert.deepEqual([result.status, result.unread, result.trapId], [403, "too slow", null]);
});

test("a trap body of exactly the limit is read whole, and an ID in an over-limit one is still named", () => {
  const result = run(`${SEND_PIECES}
    const b = bucket();
    const id = (await call(make(b), "/nope")).body.receipt_id;
    const exact = await sendPieces(b, 65536);
    const over = await sendPieces(b, 65537, { start: id });
    print({ exact: exact.status, over: over.status, unread: over.unread, named: over.trapId === id });`);
  assert.deepEqual(result, { exact: 200, over: 403, unread: "too large", named: true });
});

test("many real trap IDs sent back at once: the log still names one", () => {
  const follow = run(`
    const b = bucket();
    const id = (await call(make(b), "/nope")).body.receipt_id;
    const fakes = Array.from({ length: 20 }, () => "rcpt_" + crypto.randomUUID().replaceAll("-", ""));
    await call(make(b), "/nope", { method: "POST", body: [id, ...fakes] });
    const follow = [...b.files.values()].map(file => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
    print({ named: follow.trap_id === id, tooMany: follow.too_many_ids });`);
  assert.deepEqual(follow, { named: true, tooMany: true });
});

test("the trap's work is kept alive when the visitor hangs up", () => {
  const result = run(`
    const b = bucket();
    const jobs = [];
    const request = new Request("https://worker.test/nope", { headers: { "CF-Connecting-IP": "192.0.2.1" } });
    worker.fetch(request, make(b), { waitUntil: job => jobs.push(job) }).catch(() => {});
    const early = jobs.length;
    for (let i = 0; i < jobs.length; i++) await jobs[i];
    print({ early, kinds: [...b.files.keys()].map(key => key.split("/")[1]).sort() });`);
  assert.deepEqual(result, { early: 1, kinds: ["events", "hits"] });
});

test("yesterday's old trap hits don't count, however many there are", () => {
  const result = run(`
    const b = bucket();
    const at = time => { Date.now = () => Date.parse(time); };
    at("2027-01-04T00:30:00Z");
    await many(60, () => call(make(b), "/nope"));
    at("2027-01-05T23:00:00Z");
    lists = 0;
    const quiet = (await call(make(b), "/nope")).status;
    const listsUsed = lists;
    at("2027-01-04T23:30:00Z");
    await many(3, () => call(make(b), "/nope"));
    at("2027-01-05T23:10:00Z");
    print({ quiet, listsUsed, busy: (await call(make(b), "/nope")).status });`);
  assert.deepEqual(result, { quiet: 200, listsUsed: 2, busy: 403 });
});

test("a trap hit is kept and logged even when reading storage fails", () => {
  const result = run(`
    const b = bucket(op => op === "head" || op === "list");
    const status = (await call(make(b), "/rcpt_" + "0".repeat(32))).status;
    const event = [...b.files].find(([key]) => key.startsWith("honeypot/events/"));
    print({ status, hits: [...b.files.keys()].filter(key => key.startsWith("honeypot/hits/")).length, saved: event && JSON.parse(event[1].value).hit_saved });`);
  assert.deepEqual(result, { status: 503, hits: 1, saved: true });
});

// Sends a body in pieces, so a test can see how much of it was read.
const SEND_JSON = `
async function sendJson(env, url, { start = "", bytes = 0, stall = false }) {
  let sent = 0, started = false;
  const body = new ReadableStream({
    pull(out) {
      if (!started) { started = true; return out.enqueue(new TextEncoder().encode(start || " ")); }
      if (sent >= bytes) return stall ? new Promise(() => {}) : out.close();
      const piece = new Uint8Array(Math.min(16384, bytes - sent)).fill(32);
      sent += piece.length;
      out.enqueue(piece);
    },
  }, { highWaterMark: 0 });
  const headers = { "CF-Connecting-IP": "192.0.2.1", Authorization: "Bearer key" };
  const request = new Request("https://worker.test" + url, { method: "POST", headers, body, duplex: "half" });
  const res = await worker.fetch(request, env, { waitUntil() {} });
  return { status: res.status, error: (await res.json()).error, sent };
}
const ASK = '{"question":"hi"}', QUERY = '{"query":"hi"}';
`;

test("a too-large body to the Ask box or /query is refused early, before the AI and the log", () => {
  const result = run(`${SEND_JSON}
    const b = bucket();
    const env = make(b);
    const big = 1024 * 1024;
    const answers = [await sendJson(env, "/api/ask", { start: ASK, bytes: big }), await sendJson(env, "/query", { start: QUERY, bytes: big })];
    print({ answers, aiCalls, logs: logs(b).length });`);
  const [ask, query] = result.answers;
  assert.deepEqual([ask.status, query.status], [413, 413]);
  assert.match(ask.error, /64 KB/);
  assert.match(query.error, /256 KB/);
  assert.ok(ask.sent <= 96 * 1024, `ask read ${ask.sent} bytes`);
  assert.ok(query.sent <= 288 * 1024, `query read ${query.sent} bytes`);
  assert.deepEqual([result.aiCalls, result.logs], [0, 0]);
});

test("a body of exactly the limit is still answered", () => {
  const statuses = run(`${SEND_JSON}
    const env = make(bucket());
    print([
      (await sendJson(env, "/api/ask", { start: ASK, bytes: 64 * 1024 - ASK.length })).status,
      (await sendJson(env, "/query", { start: QUERY, bytes: 256 * 1024 - QUERY.length })).status,
    ]);`);
  assert.deepEqual(statuses, [200, 200]);
});

test("a body that never ends gets a 408 from the Ask box and /query", () => {
  const result = run(`${SEND_JSON}
    const from = performance.now();
    const late = new Promise(done => setTimeout(done, 9000, [{ status: "still waiting" }]));
    const both = Promise.all(["/api/ask", "/query"].map(url => sendJson(make(bucket()), url, { start: "{", stall: true })));
    const answers = await Promise.race([both, late]);
    print({ statuses: answers.map(a => a.status), ms: performance.now() - from, aiCalls });
    process.exit(0);`);
  assert.deepEqual([result.statuses, result.aiCalls], [[408, 408], 0]);
  assert.ok(result.ms >= 4900, `gave up after ${result.ms} ms`);
});

test("the Ask box takes text of up to 2,000 characters, and says why it refuses the rest", () => {
  const result = run(`
    const env = make(bucket());
    const answers = [];
    for (const question of ["a".repeat(2000), "a".repeat(2001), { a: 1 }]) answers.push(await ask(env, "192.0.2.1", question));
    print({ answers, aiCalls });`);
  assert.deepEqual(result.answers.map((a: any) => a.status), [200, 400, 400]);
  assert.match(result.answers[1].body.error, /2000 characters/);
  assert.match(result.answers[2].body.error, /must be text/);
  assert.equal(result.aiCalls, 1);
});

test("JSON that is not an object gets a 400", () => {
  const statuses = run(`
    const env = make(bucket());
    const send = (url, body) => call(env, url, { method: "POST", login: true, body: { toJSON: () => body } });
    print([(await send("/api/ask", null)).status, (await send("/query", null)).status, (await send("/query", 5)).status]);`);
  assert.deepEqual(statuses, [400, 400, 400]);
});

test("a trap ID written with JSON or % codes is still noticed", () => {
  const statuses = run(`
    const statuses = [];
    for (const code of ["\\\\u005f", "\\\\u005F", "\\\\U005f", "%5f", "%5cu005f"]) {
      const env = make(bucket());
      const id = (await call(env, "/nope")).body.receipt_id;
      const body = '{"id":"' + id.replace("_", code) + '"}';
      const request = new Request("https://worker.test/nope", { method: "POST", body, headers: { "CF-Connecting-IP": "192.0.2.1" } });
      statuses.push((await worker.fetch(request, env, { waitUntil() {} })).status);
    }
    print(statuses);`);
  assert.deepEqual(statuses, [403, 403, 403, 403, 403]);
});

// Sends an ID back with its "_" written as each code, and reports the answer and the event.
const SEND_CODES = `
async function sendCodes(codes) {
  const answers = [];
  for (const code of codes) {
    const b = bucket();
    const env = make(b);
    const id = (await call(env, "/nope")).body.receipt_id;
    const body = '{"id":"' + id.replace("_", () => code) + '"}';
    const request = new Request("https://worker.test/nope", { method: "POST", body, headers: { "CF-Connecting-IP": "192.0.2.1" } });
    const pending = [];
    const { status } = await worker.fetch(request, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    const event = [...b.files].filter(([key]) => key.startsWith("honeypot/events/"))
      .map(([, file]) => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
    answers.push({ status, named: event?.trap_id === id, still: event?.still_encoded ?? false });
  }
  return answers;
}
const nested = times => "%" + "25".repeat(times - 1) + "5f";
`;

test("a trap ID encoded more than once is still noticed, and named in the log", () => {
  const answers = run(`${SEND_CODES}
    print(await sendCodes(["%255f", "\\\\u00255f", "\\\\\\\\u005f", "\\\\\\\\\\\\\\\\u005f", nested(5),
      "\\\\\\\\\\\\u0075005f", "%5c\\\\u0075005f", "\\\\u005cu0075005f", "\\\\\\\\\\\\u0055005f", "\\\\u005c\\\\\\\\u005f"]));`);
  assert.deepEqual(answers, Array(10).fill({ status: 403, named: true, still: false }));
});

test("a trap ID written with %u, \\x, \\u{} or HTML codes is noticed, and named in the log", () => {
  const codes = ["%u005f", "\\x5f", "\\u{5f}", "\\u{00005f}", "&#95;", "&#0095;", "&#x5f;", "&#X5F;", "&amp;#95;",
    "%25u005f", "\\\\x5f", "%5cx5f", "\\%785f", "\\u0026#95;",
    "%25%75%30%30%35%66", "%26%23%78%35%66%3b", "%\\u0075005f", "&#\\u00785f;", "%\\u0035f"];
  const answers = run(`${SEND_CODES}
    print(await sendCodes(${JSON.stringify(codes)}));`);
  assert.deepEqual(answers, Array(codes.length).fill({ status: 403, named: true, still: false }));
});

test("a trap ID with backslash codes in the path of the address is noticed, and named in the log", () => {
  const codes = ["\\x5f", "\\X5F", "\\u005f", "\\u{5f}", "\\\\x5f", "\\%785f", "\\x5cx5f"];
  const answers = run(`
    const spell = id => [...id].map(char => "\\\\x" + char.charCodeAt(0).toString(16)).join("");
    const answers = [];
    for (const write of [...${JSON.stringify(codes)}.map(code => id => id.replace("_", () => code)), spell]) {
      const b = bucket();
      const env = make(b);
      const id = (await call(env, "/nope")).body.receipt_id;
      const { status } = await call(env, "/a/" + write(id));
      const event = [...b.files].filter(([key]) => key.startsWith("honeypot/events/"))
        .map(([, file]) => JSON.parse(file.value)).find(e => e.type === "HONEYPOT_FOLLOW");
      answers.push({ status, named: event?.trap_id === id, place: event?.found_in,
        logged: event?.follow_address === new URL("https://worker.test/a/" + write(id)).href });
    }
    print(answers);`);
  assert.deepEqual(answers, Array(codes.length + 1).fill({ status: 403, named: true, place: "address", logged: true }));
});

test("ordinary paths with /x and /u in them are not a find", () => {
  const paths = ["/xmlrpc.php", "/users/xavier", "/x41/x42/x43", "/u0041/u/1234", "/xbox/x86/x64", "/a%/20b", "/u{12}/x",
    "/x5fx5f/u005f/x5f", "/rcpt/x5f" + "0".repeat(32)];
  const statuses = run(`
    const statuses = [];
    for (const path of ${JSON.stringify(paths)}) statuses.push((await call(make(bucket()), path)).status);
    print(statuses);`);
  assert.deepEqual(statuses, Array(paths.length).fill(200));
});

test("ordinary text with codes in it is not a find, and a code for no real character breaks nothing", () => {
  const texts = ["C:\\users\\xavier\\x86", "100%u &amp; more", "&lt;b&gt; it&#39;s &#128512;", "\\xff \\u{1f600}",
    "&#99999999999999999999;", "&#x" + "f".repeat(400) + ";", "\\u{ffffffffff}"];
  const statuses = run(`
    const statuses = [];
    for (const text of ${JSON.stringify(texts)}) {
      statuses.push((await call(make(bucket()), "/nope", { method: "POST", body: { text } })).status);
    }
    print(statuses);`);
  assert.deepEqual(statuses, Array(texts.length).fill(200));
});

test("text still encoded after the last round counts as a find", () => {
  const answers = run(`${SEND_CODES}
    print(await sendCodes([nested(6), "%"]));`);
  assert.deepEqual(answers, [
    { status: 403, named: false, still: true },
    { status: 200, named: false, still: false },
  ]);
});

test("a body full of backslashes is decoded quickly", () => {
  const result = run(`
    const body = "\\\\".repeat(64 * 1024);
    const request = new Request("https://worker.test/nope", { method: "POST", body, headers: { "CF-Connecting-IP": "192.0.2.1" } });
    const from = performance.now();
    const { status } = await worker.fetch(request, make(bucket()), { waitUntil() {} });
    print({ status, length: body.length, ms: performance.now() - from });`);
  assert.deepEqual([result.status, result.length], [200, 65536]);
  assert.ok(result.ms < 1000, `took ${result.ms} ms`);
});
