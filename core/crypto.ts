import * as crypto from "crypto";

/**
 * Deterministic JSON serialization: sorts keys deeply, skips undefined values,
 * throws on circular references. All hash-producing code in this codebase must
 * use this function so that identical inputs always produce identical hashes.
 */
export function stableStringify(value: unknown): string {
    // The objects being serialized right now. One used twice side by side is fine;
    // only one inside itself is a loop.
    const open = new Set<object>();
    const normalize = (v: unknown): unknown => {
        if (v === null || v === undefined) return v;
        if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") return v;
        if (typeof v === "object") {
            if (open.has(v as object)) throw new Error("circular_json");
            open.add(v as object);
            if (Array.isArray(v)) {
                const items = v.map(normalize);
                open.delete(v);
                return items;
            }
            const out: Record<string, unknown> = {};
            for (const k of Object.keys(v as object).sort()) {
                const val = (v as Record<string, unknown>)[k];
                if (val !== undefined) out[k] = normalize(val);
            }
            open.delete(v as object);
            return out;
        }
        return v;
    };
    return JSON.stringify(normalize(value));
}

export function sha256Hex(value: Buffer | string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
}
