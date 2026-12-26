// Policy module for Mk2
// Provides policy.load(), policy.evaluate(step), policy.refuse(reason, evidenceMissing[])

export type PolicySnapshot = {
  rules: any[];
};

import * as fs from "fs";
import * as path from "path";

export type CapabilityName =
    | "scanRepo"
    | "searchDocPreview"
    | "searchDocApply"
    | "fenerisPrep"
    | "baselinePre"
    | "baselinePost"
    | "docker"
    | "memoryCheck"
    | "proposeFixes"
    | "governanceSelfTest"
    | "governanceUnlock"
    | "provenanceReseal"
    | "approvalKeyAccept"
    | "rollbackKnownGood"
    | "skjoldrFirewallStatus"
    | "skjoldrFirewallApplyProfile"
    | "skjoldrFirewallApplyRulesetFile"
    | "skjoldrFirewallExportBaseline"
    | "skjoldrFirewallRestoreBaseline"
    | "skjoldrFirewallAdviseInboundRuleSets"
    | "analyzeDependency"
    | "mondayInfractionReview"
    | "mondaySystemStatus"
    | "mondayTier2Review"
    | "mondayOnboarding"
    | "wyerdTraderTradingCycle"
    | "kennrDesignExtract"
    | "kennrDesignDnaSynthesize"
    | "kennrDesignDiff"
    | "skadiLeadScan"
    | "fenerisSecurityStatus";

export type CapabilityTier = 0 | 1 | 2;

export interface CapabilityMeta {
    name: CapabilityName;
    readOnly: boolean;
    tier: CapabilityTier;
}

const CAPABILITY_META: Record<CapabilityName, CapabilityMeta> = {
    // Tier 0: safe, read-only
    scanRepo: { name: "scanRepo", readOnly: true, tier: 0 },
    searchDocPreview: { name: "searchDocPreview", readOnly: true, tier: 0 },
    memoryCheck: { name: "memoryCheck", readOnly: true, tier: 0 },

    // Tier 1+: mutating / privileged (approval required)
    governanceSelfTest: { name: "governanceSelfTest", readOnly: false, tier: 1 },
    searchDocApply: { name: "searchDocApply", readOnly: false, tier: 1 },
    fenerisPrep: { name: "fenerisPrep", readOnly: true, tier: 1 },
    baselinePre: { name: "baselinePre", readOnly: false, tier: 1 },
    baselinePost: { name: "baselinePost", readOnly: true, tier: 1 },

    proposeFixes: { name: "proposeFixes", readOnly: false, tier: 1 },

    rollbackKnownGood: { name: "rollbackKnownGood", readOnly: false, tier: 2 },
    governanceUnlock: { name: "governanceUnlock", readOnly: false, tier: 2 },
    // Accepts a changed governance config (or repairs a damaged seal) under
    // Obsidian's Judgment, with typed APPLY + the sealed approver (2026-11-27).
    provenanceReseal: { name: "provenanceReseal", readOnly: false, tier: 2 },
    // Accepts the key in /etc/auernyx/approvers for signed approvals, signed with that key.
    approvalKeyAccept: { name: "approvalKeyAccept", readOnly: false, tier: 2 },
    docker: { name: "docker", readOnly: false, tier: 2 },

    skjoldrFirewallStatus: { name: "skjoldrFirewallStatus", readOnly: true, tier: 0 },
    skjoldrFirewallApplyProfile: { name: "skjoldrFirewallApplyProfile", readOnly: false, tier: 2 },
    skjoldrFirewallApplyRulesetFile: { name: "skjoldrFirewallApplyRulesetFile", readOnly: false, tier: 2 },
    skjoldrFirewallExportBaseline: { name: "skjoldrFirewallExportBaseline", readOnly: false, tier: 2 },
    skjoldrFirewallRestoreBaseline: { name: "skjoldrFirewallRestoreBaseline", readOnly: false, tier: 2 },
    skjoldrFirewallAdviseInboundRuleSets: { name: "skjoldrFirewallAdviseInboundRuleSets", readOnly: true, tier: 0 },

    analyzeDependency: { name: "analyzeDependency", readOnly: true, tier: 0 },

    mondayInfractionReview: { name: "mondayInfractionReview", readOnly: false, tier: 1 },
    mondaySystemStatus:  { name: "mondaySystemStatus",  readOnly: true, tier: 0 },
    mondayTier2Review:   { name: "mondayTier2Review",   readOnly: true,  tier: 0 },
    mondayOnboarding:    { name: "mondayOnboarding",    readOnly: false, tier: 1 },

    // Wyerd Trader: governance-evaluated trading cycle (paper trading PoC)
    wyerdTraderTradingCycle: { name: "wyerdTraderTradingCycle", readOnly: false, tier: 1 },

    // Kennr: Design DNA Extractor — outbound calls to kennr-worker CF Worker
    kennrDesignExtract:      { name: "kennrDesignExtract",      readOnly: false, tier: 1 },
    kennrDesignDnaSynthesize:{ name: "kennrDesignDnaSynthesize", readOnly: false, tier: 1 },
    kennrDesignDiff:         { name: "kennrDesignDiff",          readOnly: true,  tier: 0 },

    // Skadi: Western Slope CO lead gen scanner — outbound calls to skadi CF Worker
    skadiLeadScan: { name: "skadiLeadScan", readOnly: false, tier: 1 },

    // Feneris: security layer status via Unix socket
    fenerisSecurityStatus: { name: "fenerisSecurityStatus", readOnly: true, tier: 0 },
};

export function getCapabilityMeta(name: CapabilityName): CapabilityMeta {
    return CAPABILITY_META[name];
}

// The allowlist is a file, so it can hold any name.
export function isKnownCapability(name: unknown): name is CapabilityName {
    return typeof name === "string" && Object.prototype.hasOwnProperty.call(CAPABILITY_META, name);
}

export function capabilityRequiresApproval(name: CapabilityName): boolean {
    // Human-in-the-loop for all operations (no exceptions).
    // Tiers still exist for classification/risk, but do not bypass approvals.
    void name;
    return true;
}

export interface AllowlistConfig {
    allowedCapabilities: CapabilityName[];
}

// Mk2 Policy class implements all required methods and allowlist logic
export class Policy {
    private readonly allowed: () => CapabilityName[];

    // A function is asked at every check, a list is fixed.
    constructor(allowed: CapabilityName[] | (() => CapabilityName[])) {
        this.allowed = typeof allowed === "function" ? allowed : () => allowed;
    }

    // Refuse with reason and missing evidence
    refuse(reason: string, evidenceMissing: string[]): { refused: true; reason: string; evidenceMissing: string[] } {
        return { refused: true, reason, evidenceMissing };
    }

    // Allowlist check for capabilities
    isAllowed(capability: CapabilityName): boolean {
        return this.allowed().includes(capability);
    }
}

// Deny-by-default: if allowlist.json is missing or unreadable, nothing is allowed.
// The explicit config/allowlist.json is the authorization document — not this fallback.
const DEFAULT_ALLOWLIST: AllowlistConfig = {
    allowedCapabilities: []
};

export function loadAllowlist(repoRoot: string): AllowlistConfig {
    try {
        const filePath = path.join(repoRoot, "config", "allowlist.json");
        if (!fs.existsSync(filePath)) return DEFAULT_ALLOWLIST;
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<AllowlistConfig>;
        const allowed = Array.isArray(parsed.allowedCapabilities)
            ? (parsed.allowedCapabilities.filter(Boolean) as CapabilityName[])
            : [];
        return { allowedCapabilities: allowed };
    } catch {
        return DEFAULT_ALLOWLIST;
    }
}

export function createPolicy(repoRoot: string): Policy {
    // Read at every check: a capability taken off the list stops working at
    // once, also in a daemon that is already running.
    return new Policy(() => loadAllowlist(repoRoot).allowedCapabilities);
}
