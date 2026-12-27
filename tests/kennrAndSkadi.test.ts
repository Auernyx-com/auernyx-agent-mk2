import assert from "node:assert/strict";
import test from "node:test";
import { kennrDesignExtract } from "../capabilities/kennrDesignExtract";
import { kennrDesignDnaSynthesize } from "../capabilities/kennrDesignDnaSynthesize";
import { kennrDesignDiff } from "../capabilities/kennrDesignDiff";
import { skadiLeadScan } from "../capabilities/skadiLeadScan";
import { GovernanceRefusalError, isBeforeAnyChange } from "../core/governanceRefusal";
import { mockFetchSequence, mockFetchNetworkFailure } from "./helpers/mockFetch";

// Kennr's 3 capabilities (extract, DNA synthesize, diff) call an external
// Cloudflare Worker through global fetch and self-report hil_gate: BYPASSED_POC
// (documented, honest, not something to "fix"). Skadi's lead scan always refuses.

const ctx = { repoRoot: "/fake", sessionId: "test-session" } as any;

test("kennrDesignExtract refuses locally (no fetch call) when neither url nor html is given", async () => {
  const mock = mockFetchSequence([]);
  try {
    const result = await kennrDesignExtract(ctx, {});
    assert.equal(result.approved, false);
    assert.ok(result.reasoning.startsWith("REFUSED"));
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("kennrDesignExtract succeeds end to end against a mocked Worker response", async () => {
  const mock = mockFetchSequence([{ ok: true, status: 200, body: { colors: ["#fff"], fonts: ["Inter"] } }]);
  try {
    const result = await kennrDesignExtract(ctx, { url: "https://example.com", label: "test" });
    assert.equal(result.approved, true);
    assert.deepEqual(result.extraction, { colors: ["#fff"], fonts: ["Inter"] });
    assert.equal(result.hil_gate.status, "BYPASSED_POC");
    assert.ok(mock.calls[0].url.endsWith("/api/extract/url"));
  } finally {
    mock.restore();
  }
});

test("kennrDesignExtract reports failure cleanly (not a thrown exception) on a non-ok Worker response", async () => {
  const mock = mockFetchSequence([{ ok: false, status: 500, body: {}, text: "internal error" }]);
  try {
    const result = await kennrDesignExtract(ctx, { html: "<html></html>" });
    assert.equal(result.approved, false);
    assert.ok(result.reasoning.includes("500"));
  } finally {
    mock.restore();
  }
});

test("kennrDesignExtract reports failure cleanly on a network-level failure", async () => {
  const mock = mockFetchNetworkFailure();
  try {
    const result = await kennrDesignExtract(ctx, { url: "https://example.com" });
    assert.equal(result.approved, false);
    assert.ok(result.reasoning.includes("network unreachable"));
  } finally {
    mock.restore();
  }
});

test("kennrDesignDnaSynthesize refuses locally when extraction_ids is missing or empty", async () => {
  const mock = mockFetchSequence([]);
  try {
    const a = await kennrDesignDnaSynthesize(ctx, {});
    assert.equal(a.approved, false);
    const b = await kennrDesignDnaSynthesize(ctx, { extraction_ids: [] });
    assert.equal(b.approved, false);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("kennrDesignDnaSynthesize succeeds end to end against a mocked Worker response", async () => {
  const mock = mockFetchSequence([{ ok: true, status: 200, body: { dna_id: "dna-1" } }]);
  try {
    const result = await kennrDesignDnaSynthesize(ctx, { extraction_ids: ["e1", "e2"], project_name: "Test" });
    assert.equal(result.approved, true);
    assert.deepEqual(result.dna, { dna_id: "dna-1" });
    assert.ok(mock.calls[0].url.endsWith("/api/analyze/dna"));
  } finally {
    mock.restore();
  }
});

test("kennrDesignDiff refuses locally when either dna id is missing", async () => {
  const mock = mockFetchSequence([]);
  try {
    const result = await kennrDesignDiff(ctx, { dna_a_id: "a" });
    assert.equal(result.approved, false);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test("kennrDesignDiff succeeds end to end against a mocked Worker response", async () => {
  const mock = mockFetchSequence([{ ok: true, status: 200, body: { changed: ["color"] } }]);
  try {
    const result = await kennrDesignDiff(ctx, { dna_a_id: "a", dna_b_id: "b" });
    assert.equal(result.approved, true);
    assert.deepEqual(result.diff, { changed: ["color"] });
    assert.ok(mock.calls[0].url.endsWith("/api/dna/diff"));
  } finally {
    mock.restore();
  }
});

test("skadiLeadScan refuses before any outside call: Auernyx has no token for its worker", async () => {
  const mock = mockFetchSequence([{ ok: true, status: 200, body: { leads: [] } }]);
  try {
    await assert.rejects(skadiLeadScan(ctx, { market: 0 }), (err: unknown) => {
      assert.ok(err instanceof GovernanceRefusalError);
      assert.equal(err.refusal.refusalReason, "BRANCH_NOT_CONNECTED");
      assert.match(err.refusal.notes ?? "", /Skadi isn't connected.*Nothing ran/);
      assert.equal(isBeforeAnyChange(err), true);
      return true;
    });
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});
