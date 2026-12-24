import { randomUUID } from "crypto";

export type WorkingMemory = Record<string, unknown>;

export interface AuernyxState {
    sessionId: string;
    startedAt: string;
    memory: WorkingMemory;
}

export function createState(): AuernyxState {
    return {
        sessionId: `${Date.now()}-${randomUUID()}`,
        startedAt: new Date().toISOString(),
        memory: {}
    };
}
