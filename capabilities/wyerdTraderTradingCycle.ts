import type { RouterContext } from "../core/router";

interface ModelVerdict {
    seat: "AUENRIX" | "GHOST" | "BASTION";
    provider: string;
    model: string;
    verdict: "BUY" | "SELL" | "HOLD" | "FAILED";
    asset: "DOGE" | "AVAX" | "NONE";
    confidence: number;
    veto: boolean;
    reasoning: string;
}

interface TradingCycleInput {
    cycle_id: string;
    timestamp: string;
    prices: { DOGE: number; AVAX: number };
    verdicts: ModelVerdict[];
}

interface TradingDecision {
    approved: boolean;
    action?: "BUY" | "SELL" | "HOLD";
    asset?: "DOGE" | "AVAX";
    confidence?: number;
    reasoning: string;
    consensus_count?: number;
    veto_active?: boolean;
    hil_gate: {
        status: "BYPASSED_POC";
        note: string;
    };
}

const HIL_GATE = {
    status: "BYPASSED_POC" as const,
    note: "LIVE_SYSTEM_WOULD_PAUSE_HERE: human operator approval required before any trade execution",
};

export async function wyerdTraderTradingCycle(ctx: RouterContext, input?: unknown): Promise<TradingDecision> {
    const data = input as TradingCycleInput;

    if (!data || !Array.isArray(data.verdicts) || data.verdicts.length !== 3) {
        return {
            approved: false,
            reasoning: "REFUSED: invalid input — expected 3 model verdicts",
            hil_gate: HIL_GATE,
        };
    }

    // Found via a top-down review, not a symptom: checking data.verdicts.length
    // === 3 alone doesn't guarantee BASTION is actually one of the 3 seats —
    // `data as TradingCycleInput` is a compile-time-only assertion, no runtime
    // guarantee the caller's seat labels are correct. Verified directly: 3
    // verdicts all labeled AUENRIX/GHOST (no BASTION at all) got approved
    // outright, silently skipping BASTION's veto and 60%-confidence-floor
    // checks below entirely, since both are gated on `bastion` being found at
    // all. Those checks are documented (see auernyx-architecture-detail
    // memory) as "a hard stop" and "binding, not advisory" — a missing seat
    // must refuse, not silently waive them.
    const seats = data.verdicts.map((v) => v.seat);
    const requiredSeats: Array<TradingCycleInput["verdicts"][number]["seat"]> = ["AUENRIX", "GHOST", "BASTION"];
    const missingSeats = requiredSeats.filter((s) => !seats.includes(s));
    const duplicateSeats = seats.filter((s, i) => seats.indexOf(s) !== i);
    if (missingSeats.length > 0 || duplicateSeats.length > 0) {
        ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.malformed_seats", {
            cycle_id: data.cycle_id,
            seats,
            missingSeats,
            duplicateSeats,
        });
        return {
            approved: false,
            reasoning: `REFUSED: verdicts must include exactly one each of AUENRIX, GHOST, BASTION — got [${seats.join(", ")}]`,
            hil_gate: HIL_GATE,
        };
    }

    ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.start", {
        cycle_id: data.cycle_id,
        timestamp: data.timestamp,
        prices: data.prices,
    });

    // Any FAILED verdict fails the whole cycle — no guessing with incomplete data
    const failedSeats = data.verdicts.filter(v => v.verdict === "FAILED").map(v => v.seat);
    if (failedSeats.length > 0) {
        ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.model_failure", {
            cycle_id: data.cycle_id,
            failed_seats: failedSeats,
        });
        return {
            approved: false,
            reasoning: `REFUSED: model failure on seats [${failedSeats.join(", ")}] — fail closed`,
            hil_gate: HIL_GATE,
        };
    }

    // BASTION veto check — hard stop regardless of consensus
    const bastion = data.verdicts.find(v => v.seat === "BASTION");
    if (bastion?.veto) {
        ctx.ledger?.append(ctx.sessionId, "wyerd-trader.bastion.veto", {
            cycle_id: data.cycle_id,
            bastion_reasoning: bastion.reasoning,
        });
        return {
            approved: false,
            veto_active: true,
            reasoning: `REFUSED: BASTION veto active — ${bastion.reasoning}`,
            hil_gate: HIL_GATE,
        };
    }

    // Checked before the floor: a missing number is never "below 60", so it used to pass.
    const badConfidence = data.verdicts.filter(v => !(typeof v.confidence === "number" && v.confidence >= 0 && v.confidence <= 100));
    if (badConfidence.length > 0) {
        const badSeats = badConfidence.map(v => v.seat);
        ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.bad_confidence", { cycle_id: data.cycle_id, seats: badSeats });
        return {
            approved: false,
            reasoning: `REFUSED: confidence must be a number from 0 to 100 — missing or wrong on [${badSeats.join(", ")}]`,
            hil_gate: HIL_GATE,
        };
    }

    // BASTION confidence floor: binding, not advisory
    const CONFIDENCE_FLOOR = 60;
    if (bastion && bastion.confidence < CONFIDENCE_FLOOR) {
        return {
            approved: false,
            reasoning: `REFUSED: BASTION confidence ${bastion.confidence}% below ${CONFIDENCE_FLOOR}% floor — binding, not advisory`,
            hil_gate: HIL_GATE,
        };
    }

    // Consensus check: need 2/3 agreement on both action AND asset.
    //
    // Independent-audit finding (2026-09-08, round 11, medium): this comment
    // always said "both action AND asset," but the code only ever checked
    // action for a 2-vote majority -- the asset was whichever got the most
    // votes WITHIN that action group, even if that was just 1 vote (e.g.
    // AUENRIX: BUY DOGE, GHOST: BUY AVAX -- 2/3 on BUY, but DOGE and AVAX
    // each have only 1/3 real support). Confirmed directly: that exact split
    // returned approved:true, asset:"DOGE", reasoning "2/3 consensus — BUY
    // DOGE," misrepresenting a real 2/3 action agreement as also being 2/3
    // asset agreement it never had. A human reviewing that output (this
    // capability's whole HIL-gate design) would reasonably read "2/3
    // consensus" as covering the specific asset named, not just the verb.
    // Fixed by bucketing on the (action, asset) PAIR directly -- consensus
    // now means at least 2 of the 3 votes matched on exactly the same
    // action and asset, and consensus_count/avg confidence reflect only
    // those matching votes, not the whole action group.
    const decisionCounts: Record<string, { action: string; asset: string; count: number; confidences: number[] }> = {};
    for (const v of data.verdicts) {
        const key = `${v.verdict}|${v.asset}`;
        if (!decisionCounts[key]) {
            decisionCounts[key] = { action: v.verdict, asset: v.asset, count: 0, confidences: [] };
        }
        decisionCounts[key].count++;
        decisionCounts[key].confidences.push(v.confidence);
    }

    let majorityAction: string | null = null;
    let majorityAsset: string | null = null;
    let consensusCount = 0;
    let avgConfidence = 0;

    for (const info of Object.values(decisionCounts)) {
        if (info.count >= 2) {
            majorityAction = info.action;
            majorityAsset = info.asset;
            consensusCount = info.count;
            avgConfidence = info.confidences.reduce((a, b) => a + b, 0) / info.confidences.length;
            break;
        }
    }

    if (!majorityAction || majorityAction === "HOLD" || !majorityAsset || majorityAsset === "NONE") {
        const actionCounts: Record<string, number> = {};
        for (const v of data.verdicts) actionCounts[v.verdict] = (actionCounts[v.verdict] ?? 0) + 1;
        ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.no_consensus", {
            cycle_id: data.cycle_id,
            action_counts: actionCounts,
            decision_counts: decisionCounts,
        });
        return {
            approved: false,
            action: "HOLD",
            reasoning: `No actionable consensus — votes: ${JSON.stringify(actionCounts)}`,
            consensus_count: consensusCount,
            hil_gate: HIL_GATE,
        };
    }

    ctx.ledger?.append(ctx.sessionId, "wyerd-trader.cycle.approved", {
        cycle_id: data.cycle_id,
        action: majorityAction,
        asset: majorityAsset,
        consensus_count: consensusCount,
        avg_confidence: avgConfidence,
    });

    return {
        approved: true,
        action: majorityAction as "BUY" | "SELL",
        asset: majorityAsset as "DOGE" | "AVAX",
        confidence: Math.round(avgConfidence),
        reasoning: `${consensusCount}/3 consensus — ${majorityAction} ${majorityAsset} @ avg confidence ${avgConfidence.toFixed(1)}%`,
        consensus_count: consensusCount,
        hil_gate: HIL_GATE,
    };
}
