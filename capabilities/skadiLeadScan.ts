import type { RouterContext } from "../core/router";
import { beforeAnyChange, GovernanceRefusalError } from "../core/governanceRefusal";

// Refuses before any outside call: Skadi's worker has required an admin token since
// 2026-08-29 (docs/SECURITY_INCIDENT_2026-08-29.md), and Auernyx doesn't have one to send.
export async function skadiLeadScan(_ctx: RouterContext, _input?: unknown): Promise<never> {
    throw beforeAnyChange(new GovernanceRefusalError({
        system: "skadi",
        requestedAction: "skadiLeadScan",
        refusalReason: "BRANCH_NOT_CONNECTED",
        policyRefs: ["capabilities.skadiLeadScan"],
        riskLevel: "MEDIUM",
        whatWouldBeRequired: "Give Auernyx a safe way to hold Skadi's admin token and send it to the worker",
        notes: "Skadi isn't connected: its worker requires an admin token that Auernyx doesn't send yet, so a scan would be turned away. Nothing ran.",
    }));
}
