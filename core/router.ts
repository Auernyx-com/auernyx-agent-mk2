// Router module for Mk2
// Executes approved steps only, never thinks

import { capabilityRequiresApproval, CapabilityName, getCapabilityMeta, loadAllowlist, Policy } from "./policy";
import { Approval, ApprovalRequiredError, approvalIdentity, isValidApproval, isValidStepApproval, StepApproval } from "./approvals";
import { loadConfig } from "./config";
import { readGovernanceLock } from "./governanceLock";
import { asRefusal, RouterRefusalError } from "./governanceRefusal";
import { lockedByMissingEntries } from "./ledgerTip";
import { judgmentInForce } from "./provenance";
import { isRiskToleranceFailClosed, readKintsugiPolicy } from "./kintsugi/memory";
import type { PlanStep } from "./planner";
import { runsWithOldKey, SignedApprovals } from "./signedApproval";
import { SIGNED_EVENT, type SignedApproval } from "./signingRecords";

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

    // Attached by the router: who checks signatures, and the one it just found good.
    signing?: SignedApprovals;
    signed?: SignedApproval;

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

// What each command starts with. Only the first words count: text further on (a
// name, a path, a reason) must never pick another command. First match wins, so a
// longer command stands above the shorter one it starts with.
const COMMANDS: Array<[RegExp, CapabilityName]> = ([
    ["scan", "scanRepo"],
    ["search doc(s|ument|uments)? apply", "searchDocApply"],
    ["search doc(s|ument|uments)?", "searchDocPreview"],

    ["feneris (security )?status|security status|honeypot", "fenerisSecurityStatus"],
    ["feneris", "fenerisPrep"],

    ["baseline pre", "baselinePre"],
    ["baseline post", "baselinePost"],
    ["memory", "memoryCheck"],
    ["propose fixes|fix|suggest fix(es)?", "proposeFixes"],
    ["governance (self test|selftest)", "governanceSelfTest"],
    ["governance unlock", "governanceUnlock"],
    ["(provenance )?re ?seal", "provenanceReseal"],
    ["signing accept key", "approvalKeyAccept"],
    ["rollback|known good|kgs", "rollbackKnownGood"],

    ["(skjoldr|firewall) status", "skjoldrFirewallStatus"],
    ["(skjoldr|firewall) export baseline", "skjoldrFirewallExportBaseline"],
    ["(skjoldr|firewall) restore baseline", "skjoldrFirewallRestoreBaseline"],
    ["(skjoldr|firewall) apply profile", "skjoldrFirewallApplyProfile"],
    ["(skjoldr|firewall) apply (ruleset|rule set|file)", "skjoldrFirewallApplyRulesetFile"],
    ["(skjoldr|firewall) (advise|advice|recommend) (inbound|ib)", "skjoldrFirewallAdviseInboundRuleSets"],

    ["analyze dependency", "analyzeDependency"],
    ["docker", "docker"],

    ["(monday )?system status|monday (status|system)", "mondaySystemStatus"],
    ["(monday )?onboarding", "mondayOnboarding"],
    ["(monday )?(tier ?2|high risk)|monday review", "mondayTier2Review"],
    ["monday|infraction review|hil review", "mondayInfractionReview"],

    ["wyerd trader|trading cycle", "wyerdTraderTradingCycle"],

    ["kennr (design )?diff", "kennrDesignDiff"],
    ["kennr (design )?(dna|synthesize|synthesis)", "kennrDesignDnaSynthesize"],
    ["kennr", "kennrDesignExtract"],
    ["skadi|lead scan|lead gen", "skadiLeadScan"],
] as Array<[string, CapabilityName]>).map(([command, name]) => [new RegExp(`^(${command})(?=$|[ .,:;!?])`), name]);

// Recovery commands that also run under Judgment. They check the approver themselves,
// against the seal: under Judgment the config is exactly what may have been edited.
const APPROVED_BY_SEAL: CapabilityName[] = ["provenanceReseal", "approvalKeyAccept"];

export function createRouter(policy: Policy, capabilities: Record<CapabilityName, CapabilityFn>, signing = new SignedApprovals()): Router {
    async function runInternal(capability: CapabilityName, ctx: RouterContext, input?: unknown, approval?: Approval): Promise<unknown> {
        // Block any direct execution that isn't explicitly marked as plan-based.
        if (!ctx.execution) {
            throw asRefusal(new Error("direct_execution_disabled"));
        }

        if (!policy.isAllowed(capability)) {
            // An empty, missing or damaged allowlist blocks everything, the review of
            // infractions too. That is one fault, and a Feneris scan has a rule for it.
            // Trying to review infractions never opens another one.
            const listed = capability !== "mondayInfractionReview" && loadAllowlist(ctx.repoRoot).allowedCapabilities.length > 0;
            throw new RouterRefusalError(`Policy blocked capability: ${capability}`, "REFUSE_NOT_ALLOWLISTED", listed ? "NOT_ALLOWLISTED" : undefined);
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
        // approvalKeyAccept joined it 2026-12-26 (Justin): a stolen or lost key can't
        // wait for the seal, and without an accepted key the re-seal itself is
        // refused. It writes only a key record, its twins and an infraction.
        //
        // The seal is checked again here, right before the write, instead of
        // trusting that an earlier check managed to leave its marker file.
        if (!getCapabilityMeta(capability).readOnly && !APPROVED_BY_SEAL.includes(capability) && judgmentInForce(ctx.repoRoot)) {
            throw new RouterRefusalError("obsidian_judgment_active", "REFUSE_JUDGMENT_ACTIVE");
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
        const allowedWhileClosed: CapabilityName[] = ["memoryCheck", "governanceSelfTest", "governanceUnlock", ...APPROVED_BY_SEAL];
        const lock = readGovernanceLock(ctx.repoRoot);
        if (lock.locked) {
            if (!allowedWhileClosed.includes(capability)) {
                throw new RouterRefusalError(`governance_locked: ${lock.reason ?? "(unset)"}`, "REFUSE_SYSTEM_LOCKED");
            }
        }
        // Not in the lock file yet; the entry for this refusal turns the lock on.
        const missingEntries = allowedWhileClosed.includes(capability) ? undefined : lockedByMissingEntries(ctx.repoRoot);
        if (missingEntries) throw new RouterRefusalError(`governance_locked: ${missingEntries}`, "REFUSE_SYSTEM_LOCKED");

        // Kintsugi FAILED_CLOSED behaves like the governance lock (Justin's
        // decision, 2026-11-27): the same recovery/status capabilities run
        // (now five, with provenanceReseal and approvalKeyAccept), everything else is refused,
        // read-only included. Before this the
        // only riskTolerance check was the Tier 2 gate below, so FAILED_CLOSED
        // ran every Tier 0/1 capability, writes included, exactly like
        // WITHIN_TOLERANCE. An unknown value counts as FAILED_CLOSED. The way
        // out is governanceUnlock (typed APPLY + audit ledger + self-test
        // checks), which drops only to WITHIN_TOLERANCE.
        const { policy: kintsugiPolicy, problem: policyProblem } = readKintsugiPolicy(ctx.repoRoot);
        if (isRiskToleranceFailClosed(kintsugiPolicy.riskTolerance) && !allowedWhileClosed.includes(capability)) {
            throw new RouterRefusalError(`kintsugi_failed_closed: riskTolerance=${JSON.stringify(kintsugiPolicy.riskTolerance) ?? "missing"}${policyProblem ? `. ${policyProblem.detail}. The way out is governanceUnlock with typed APPLY` : ""}`, "REFUSE_SYSTEM_LOCKED");
        }

        // The approver's key is too old, or something about it, its dates or the clock is off
        // (Justin, 2026-12-26): nothing writes until that is resolved, governanceUnlock and an
        // applied re-seal included.
        const limit = runsWithOldKey(capability, input) ? undefined : signing.keyLimit(ctx.repoRoot);
        if (limit?.locked) throw new RouterRefusalError(limit.message, "REFUSE_SYSTEM_LOCKED");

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
        // approvalKeyAccept too: proposeFixes needs a signature, so until a key is
        // accepted nothing could raise the policy to CONTROLLED.
        const exemptFromControlledGate = capability === "governanceUnlock" || APPROVED_BY_SEAL.includes(capability);
        if (!exemptFromControlledGate && meta.tier >= 2 && kintsugiPolicy.riskTolerance !== "CONTROLLED") {
            throw new Error("risk_tolerance_insufficient");
        }

        let signed: SignedApproval | undefined;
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
            // approvalKeyAccept does the same.
            if (!meta.readOnly && !APPROVED_BY_SEAL.includes(capability)) {
                const expected = cfg.governance.approverIdentity.trim();
                if (expected.length === 0) {
                    throw new RouterRefusalError("no_authority: approverIdentity not configured", "REFUSE_NO_AUTHORITY");
                }
                const provided = approvalIdentity(approval);
                if (!provided || provided.trim() !== expected) {
                    // A forgotten identity is a slip; a wrong one is an infraction.
                    throw new RouterRefusalError("no_authority", "REFUSE_NO_AUTHORITY", provided?.trim() ? "WRONG_IDENTITY" : undefined);
                }
            }

            // On top of the identity, never instead of it. Re-seal is covered too.
            signed = signing.check({ repoRoot: ctx.repoRoot, capability, planId: ctx.execution.planId, stepId: ctx.execution.stepId }, input, approval);
            // After a breach this shows what the old key approved, so nothing runs without it.
            if (signed) {
                const entry = ctx.ledger?.append(ctx.sessionId, SIGNED_EVENT, { command: capability, plan: ctx.execution.planId, key: signed.key.fingerprint, reason: approval.reason }) as { persisted?: boolean } | undefined;
                if (entry?.persisted === false) throw asRefusal(new Error("audit_ledger_not_saved: the signed approval could not be written to the audit ledger. Nothing ran. Check disk space and permissions on logs/, then try again"));
            }
        }

        const fn = capabilities[capability];
        if (!meta.readOnly) ctx.onWriteStart?.();
        return fn({ ...ctx, approval, signing, signed }, input);
    }

    return {
        route(intent: Intent): CapabilityName | null {
            const text = intent.raw.trim().toLowerCase().replace(/^auernyx\s+/, "");
            // The exact name of a capability, as the docs and the allowlist write it.
            const first = text.split(/\s/, 1)[0];
            const named = (Object.keys(capabilities) as CapabilityName[]).find((name) => name.toLowerCase() === first);
            if (named) return named;

            // "self-test", "self test" and "known_good" are written both ways.
            const words = text.replace(/[-_\s]+/g, " ");
            return COMMANDS.find(([command]) => command.test(words))?.[1] ?? null;
        },

        async executeStep(step: PlanStep, ctx: RouterContext, approval: StepApproval): Promise<unknown> {
            if (!ctx.execution || ctx.execution.stepId !== step.id) {
                throw asRefusal(new Error("direct_execution_disabled"));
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
