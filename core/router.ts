// Router module for Mk2
// Executes approved steps only, never thinks

import { capabilityRequiresApproval, CapabilityName, getCapabilityMeta, Policy } from "./policy";
import { Approval, ApprovalRequiredError, approvalIdentity, isValidApproval, isValidStepApproval, StepApproval } from "./approvals";
import { loadConfig } from "./config";
import { readGovernanceLock } from "./governanceLock";
import { judgmentInForce } from "./provenance";
import { isRiskToleranceFailClosed, readKintsugiPolicy } from "./kintsugi/memory";
import type { PlanStep } from "./planner";

export interface Intent {
    raw: string;
}

export interface RouterContext {
    repoRoot: string;
    sessionId: string;

    // Optional: provided by core/server and CLI so capabilities can emit evidence.
    ledger?: {
        append(sessionId: string, event: string, data?: unknown): unknown;
    };

    // Attached by the router after validation.
    approval?: Approval;

    // Set only by the orchestrator (runLifecycle/daemon) to prove execution is plan-based.
    execution?: {
        planId: string;
        stepId: string;
    };

    // Called once every gate has passed, just before a writing capability runs.
    onWriteStart?: () => void;
}

export type CapabilityFn = (ctx: RouterContext, input?: unknown) => Promise<unknown>;

export interface Router {
    route(intent: Intent): CapabilityName | null;
    executeStep(step: PlanStep, ctx: RouterContext, approval: StepApproval): Promise<unknown>;
    // Legacy entrypoint: disabled unless ctx.execution is present.
    run(capability: CapabilityName, ctx: RouterContext, input?: unknown, approval?: Approval): Promise<unknown>;
}

export function createRouter(policy: Policy, capabilities: Record<CapabilityName, CapabilityFn>): Router {
    async function runInternal(capability: CapabilityName, ctx: RouterContext, input?: unknown, approval?: Approval): Promise<unknown> {
        // Block any direct execution that isn't explicitly marked as plan-based.
        if (!ctx.execution) {
            throw new Error("direct_execution_disabled");
        }

        if (!policy.isAllowed(capability)) {
            throw new Error(`Policy blocked capability: ${capability}`);
        }

        // Obsidian's Judgment: when active, refuse all privileged (non-readOnly) capabilities.
        // Enforcement is behavioral; UI is downstream.
        //
        // provenanceReseal is the one writing capability allowed under Judgment
        // (2026-11-27, Justin): it is the recorded way out, the same way
        // governanceUnlock is the way out of the lock. It writes only a seal
        // record, a sealed copy and its Kintsugi record, and only with typed
        // APPLY, the approver named in the seal, and every self-test check.
        //
        // The seal is checked again here, right before the write, instead of
        // trusting that an earlier check managed to leave its marker file.
        if (!getCapabilityMeta(capability).readOnly && capability !== "provenanceReseal" && judgmentInForce(ctx.repoRoot)) {
            throw new Error("obsidian_judgment_active");
        }

        const cfg = loadConfig(ctx.repoRoot);
        const meta = getCapabilityMeta(capability);
        if (!cfg.writeEnabled && !meta.readOnly) {
            throw new Error("write_disabled");
        }

        // Governance lock: while locked, only allow minimal recovery/status operations.
        // provenanceReseal joined the list 2026-11-27 (Justin): governanceUnlock
        // writes, so Judgment refuses it, and with Judgment and the lock both on
        // there would otherwise be no recorded way out at all. Re-seal never
        // clears the lock or FAILED_CLOSED; only governanceUnlock does.
        const allowedWhileClosed: CapabilityName[] = ["memoryCheck", "governanceSelfTest", "governanceUnlock", "provenanceReseal"];
        const lock = readGovernanceLock(ctx.repoRoot);
        if (lock.locked) {
            if (!allowedWhileClosed.includes(capability)) {
                throw new Error(`governance_locked: ${lock.reason ?? "(unset)"}`);
            }
        }

        // Kintsugi FAILED_CLOSED behaves like the governance lock (Justin's
        // decision, 2026-11-27): the same recovery/status capabilities run
        // (now four, with provenanceReseal), everything else is refused,
        // read-only included. Before this the
        // only riskTolerance check was the Tier 2 gate below, so FAILED_CLOSED
        // ran every Tier 0/1 capability, writes included, exactly like
        // WITHIN_TOLERANCE. An unknown value counts as FAILED_CLOSED. The way
        // out is governanceUnlock (typed APPLY + audit ledger + self-test
        // checks), which drops only to WITHIN_TOLERANCE.
        const { policy: kintsugiPolicy, problem: policyProblem } = readKintsugiPolicy(ctx.repoRoot);
        if (isRiskToleranceFailClosed(kintsugiPolicy.riskTolerance) && !allowedWhileClosed.includes(capability)) {
            throw new Error(`kintsugi_failed_closed: riskTolerance=${JSON.stringify(kintsugiPolicy.riskTolerance) ?? "missing"}${policyProblem ? `. ${policyProblem.detail}. Run governanceUnlock with typed APPLY to put the last recorded one back` : ""}`);
        }

        // Risk tolerance gate: Tier 2 operations require the policy to be explicitly
        // elevated to CONTROLLED. WITHIN_TOLERANCE is the default operating mode and
        // does not authorize high-risk capabilities. Use proposeFixes to elevate.
        //
        // governanceUnlock is exempt from this specific gate, deliberately. Gating
        // the unlock capability behind an already-CONTROLLED risk tolerance is
        // circular: CONTROLLED is exactly the state governanceUnlock exists to help
        // reach, and proposeFixes (the only capability that elevates risk tolerance)
        // is not on the governance-lock allowlist below, so it cannot run while
        // locked either. Without this exemption, a lock tripped at the default
        // WITHIN_TOLERANCE risk tolerance could never be cleared through the
        // capability system at all. governanceUnlock still enforces its own real
        // gate — ledger integrity must verify — before it will actually unlock.
        //
        // provenanceReseal is exempt for the same reason: under Judgment,
        // proposeFixes (the only way to CONTROLLED) is refused, so requiring
        // CONTROLLED would leave Judgment with no way out. It enforces its own
        // gates (typed APPLY, sealed approver, audit ledger, self-test checks).
        const exemptFromControlledGate = capability === "governanceUnlock" || capability === "provenanceReseal";
        if (!exemptFromControlledGate && meta.tier >= 2 && kintsugiPolicy.riskTolerance !== "CONTROLLED") {
            throw new Error("risk_tolerance_insufficient");
        }

        if (capabilityRequiresApproval(capability)) {
            if (!isValidApproval(approval)) {
                throw new ApprovalRequiredError(capability);
            }

            // Identity enforcement applies to controlled (non-readonly) operations only.
            // Read-only operations require a valid approval for audit trail but do not
            // require identity — routine checks should not be blocked by identity gate.
            //
            // Fail-closed, not fail-open: an unconfigured approverIdentity means no
            // approver has been authorized yet, not "skip the identity check." The
            // previous behavior treated an empty default the same as "identity checking
            // intentionally off," which let any syntactically-valid approval object
            // (no proof a human actually approved anything) through for every tier-1/2
            // capability whenever this one config field was left at its default.
            //
            // provenanceReseal is checked against the approver named in the
            // SEAL, inside the capability, not against this config value: under
            // Judgment the config is exactly what changed, so checking it here
            // would let anyone who wrote their own name into it approve the
            // re-seal, and would block a real handover (the current approver
            // signing off on a new one). The capability refuses before writing
            // anything unless the identity matches the sealed approver.
            if (!meta.readOnly && capability !== "provenanceReseal") {
                const expected = cfg.governance.approverIdentity.trim();
                if (expected.length === 0) {
                    throw new Error("no_authority: approverIdentity not configured");
                }
                const provided = approvalIdentity(approval);
                if (!provided || provided.trim() !== expected) {
                    throw new Error("no_authority");
                }
            }
        }

        const fn = capabilities[capability];
        if (!meta.readOnly) ctx.onWriteStart?.();
        return fn({ ...ctx, approval }, input);
    }

    return {
        route(intent: Intent): CapabilityName | null {
            const text = intent.raw.trim().toLowerCase();
            if (text.startsWith("scan")) return "scanRepo";
            if (text.startsWith("search doc")) {
                if (text.includes("apply")) return "searchDocApply";
                return "searchDocPreview";
            }
            if (text.includes("feneris")) return "fenerisPrep";
            if (text.includes("baseline pre")) return "baselinePre";
            if (text.includes("baseline post")) return "baselinePost";

            if (text.includes("memory")) return "memoryCheck";
            if (text.includes("propose fixes") || text.startsWith("fix") || text.includes("suggest fix")) return "proposeFixes";

            if (text.includes("governance") && (text.includes("self") || text.includes("selftest") || text.includes("self-test"))) {
                return "governanceSelfTest";
            }
            if (text.includes("governance") && text.includes("unlock")) return "governanceUnlock";
            if (text.includes("reseal") || text.includes("re-seal")) return "provenanceReseal";

            if (text.includes("rollback") || text.includes("known good") || text.includes("known_good") || text.includes("kgs")) {
                return "rollbackKnownGood";
            }

            if (text.includes("skjoldr") || text.includes("firewall")) {
                if (text.includes("status")) return "skjoldrFirewallStatus";
                if (text.includes("export") && text.includes("baseline")) return "skjoldrFirewallExportBaseline";
                if (text.includes("restore") && text.includes("baseline")) return "skjoldrFirewallRestoreBaseline";
                if (text.includes("apply") && text.includes("profile")) return "skjoldrFirewallApplyProfile";
                if (text.includes("apply") && (text.includes("ruleset") || text.includes("rule set") || text.includes("file"))) {
                    return "skjoldrFirewallApplyRulesetFile";
                }
                if (text.includes("advise") || text.includes("advice") || text.includes("recommend")) {
                    if (text.includes("inbound") || text.includes("ib")) {
                        return "skjoldrFirewallAdviseInboundRuleSets";
                    }
                }
            }

            if (text.includes("analyze") && text.includes("dependency")) return "analyzeDependency";
            if (text.includes("docker")) return "docker";
            if (
                text.includes("system status") ||
                (text.includes("monday") && (text.includes("status") || text.includes("system")))
            ) {
                return "mondaySystemStatus";
            }
            if (text.includes("onboarding")) return "mondayOnboarding";

            if (
                text.includes("tier 2") || text.includes("tier2") ||
                text.includes("high risk") || text.includes("high-risk") ||
                (text.includes("monday") && text.includes("review") && !text.includes("infraction"))
            ) {
                return "mondayTier2Review";
            }
            if (text.includes("monday") || text.includes("infraction review") || text.includes("hil review")) {
                return "mondayInfractionReview";
            }

            if (text.includes("wyerd trader") || text.includes("trading cycle")) {
                return "wyerdTraderTradingCycle";
            }

            if (text.includes("kennr")) {
                if (text.includes("diff")) return "kennrDesignDiff";
                if (text.includes("dna") || text.includes("synthesize") || text.includes("synthesis")) return "kennrDesignDnaSynthesize";
                return "kennrDesignExtract";
            }

            if (text.includes("skadi") || text.includes("lead scan") || text.includes("lead gen")) {
                return "skadiLeadScan";
            }
            if (text.includes("feneris") || text.includes("security status") || text.includes("honeypot")) {
                return "fenerisSecurityStatus";
            }

            return null;
        },

        async executeStep(step: PlanStep, ctx: RouterContext, approval: StepApproval): Promise<unknown> {
            if (!ctx.execution || ctx.execution.stepId !== step.id) {
                throw new Error("direct_execution_disabled");
            }
            if (!isValidStepApproval(approval) || approval.stepId !== step.id) {
                throw new ApprovalRequiredError(step.tool.name);
            }

            const meta = getCapabilityMeta(step.tool.name);

            // Require APPLY for any non-readonly planned step.
            if (!meta.readOnly) {
                if ((approval as any)?.apply !== true) {
                    throw new Error("apply_flag_required");
                }
                if (approval.confirm !== "APPLY") {
                    throw new Error("confirm_required");
                }
            }

            // Reuse the same governance policy enforcement as legacy run.
            return runInternal(step.tool.name, ctx, step.input, approval);
        },

                async run(capability: CapabilityName, ctx: RouterContext, input?: unknown, approval?: Approval): Promise<unknown> {
                    return runInternal(capability, ctx, input, approval);
                }
            };
        }
