// Loaded into every process of a test run by tools/run-tests.mjs. Tests must not
// depend on /etc/auernyx/approvers: with signed approvals on for real on this PC,
// every older test that approves with a typed name would be refused.
//
// It lives here and not in core/ on purpose: Mk2 itself has no setting that moves
// that file. A test that names its own file still gets that one.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const compiled = path.join(__dirname, "..", "dist", "core", "signedApproval.js");
if (fs.existsSync(compiled)) {
  const m = require(compiled);
  const Real = m.SignedApprovals;
  const approversFile = path.join(os.tmpdir(), "no-approvers-in-tests", "approvers");
  m.SignedApprovals = class extends Real {
    constructor(options = {}) {
      super({ approversFile, ...options });
    }
  };
}
