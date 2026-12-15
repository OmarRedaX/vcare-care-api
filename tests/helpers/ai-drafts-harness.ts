import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { Test } from "supertest";
import { AiAssistController } from "../../src/app/ai-assist/controller/ai-assist.controller";
import { AiBudgetService } from "../../src/app/ai-assist/service/ai-budget.service";
import { AiDraftQueueService } from "../../src/app/ai-assist/service/ai-draft-queue.service";
import { AiDraftsService } from "../../src/app/ai-assist/service/ai-drafts.service";
import { ConsultationsController } from "../../src/app/consultations/controller/consultations.controller";
import { ConsultationsService } from "../../src/app/consultations/service/consultations.service";
import { getEnv } from "../../src/lib/config/env";
import type { Env } from "../../src/lib/config/types";
import { container } from "../../src/lib/di/container";
import { TOKENS } from "../../src/lib/di/tokens";
import { db } from "../../src/lib/knex/knex";
import type { LlmPort, LlmReservation, LlmRequest, LlmResult } from "../../src/lib/llm/types";
import { logger } from "../../src/lib/logger/logger";
import type { TickOutcome } from "../../src/lib/worker/types";
import { buildWorkerLoops } from "../../src/worker-loops";
import { buildTestApps } from "./app";
import { bookingBody, DAY, HOUR, MINUTE, PATIENT, useConsultationsHarness } from "./consultations-harness";
import type { Actor, ConsultationsHarness } from "./consultations-harness";
import { ownerDb } from "./db";
import { captureLogs } from "./log-capture";

/** Synthetic markers: none may reach a log line, audit metadata or a Redis value. */
export const AI_COMPLAINT = "SYNTHETIC-COMPLAINT-6101 mild headache";
export const AI_ANSWER = "SYNTHETIC-ANSWER-6102";

export const PARSE_ANSWER = {
    chiefComplaint: AI_ANSWER, symptoms: [{ name: "headache", duration: null, severity: "mild" }], mentionedBackground: [], urgency: "routine",
};

/** A valid summary answer for whatever visits were sent. */
export function summaryAnswer(call: LlmRequest): Record<string, unknown> {
    const sent = (JSON.parse(call.input) as { visits: Array<{ visit: number }> }).visits;
    return { overview: AI_ANSWER, currentComplaint: AI_ANSWER, history: sent.map((entry) => ({ visit: entry.visit, points: ["Synthetic point"] })), openPoints: [] };
}

export const answered = (data: unknown): LlmResult => ({ ok: true, data, model: "stub-model", usage: { inputTokens: 100, outputTokens: 50 } });
export const providerFailed = (code: Extract<LlmResult, { ok: false }>["code"] = "provider_error"): LlmResult => ({ ok: false, code, model: null, usage: null });
export const goodAnswer = (call: LlmRequest): LlmResult => answered(call.schemaName === "complaint_parse" ? PARSE_ANSWER : summaryAnswer(call));

/** The model is system-external: a scripted port. */
export class ScriptedDraftLlm implements LlmPort {
    calls: LlmRequest[] = [];
    respond: (call: LlmRequest, index: number) => LlmResult | Promise<LlmResult> = goodAnswer;
    canAttempt(): boolean { return true; }
    reserve(): LlmReservation { return { generateStructured: (request) => this.generateStructured(request), release: () => undefined }; }
    async generateStructured(call: LlmRequest): Promise<LlmResult> {
        this.calls.push(call);
        return this.respond(call, this.calls.length);
    }
    reset(): void {
        this.calls = [];
        this.respond = goodAnswer;
    }
}

/** Polls until `condition` holds; fails instead of hanging. */
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
    for (let spin = 0; spin < 500; spin += 1) {
        if (await condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("condition not reached");
}

export type DraftRow = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const pastInstant = (): unknown => ownerDb.raw("NOW() - interval '1 second'");
export const futureInstant = (): unknown => ownerDb.raw("NOW() + interval '90 seconds'");

export interface AiDraftsHarness {
    h: ConsultationsHarness;
    llm: ScriptedDraftLlm;
    env(): Env;
    /** Rebuilds the public app with env changes; the returned app also becomes the default target. */
    build(changes?: Partial<Env>): Express;
    send(verb: "get" | "post" | "patch", path: string, actor?: Actor | null, payload?: object): Test;
    sendAs(token: string, verb: "get" | "post" | "patch", path: string): Test;
    summaries(consultationId: number, actor?: Actor | null): Test;
    list(consultationId: number, query?: string, actor?: Actor | null): Test;
    confirm(draftId: number, actor?: Actor | null): Test;
    reject(draftId: number, actor?: Actor | null): Test;
    book(complaintText?: string): Promise<number>;
    /** One tick of the real `ai-drafts` loop as `care-worker` builds it. */
    tick(changes?: Partial<Env>, port?: LlmPort, signal?: AbortSignal): Promise<TickOutcome | void>;
    /** A booked consultation of the default pair in its own future slot. */
    seedSlot(changes?: Record<string, unknown>): Promise<number>;
    /** A due `pending` job (a parse requested by the patient unless overridden). */
    seedJob(consultationId: number, changes?: Record<string, unknown>): Promise<number>;
    drafts(): Promise<DraftRow[]>;
    draft(id: number): Promise<DraftRow>;
    setDraft(id: number, changes: Record<string, unknown>): Promise<void>;
    aiAudits(): Promise<DraftRow[]>;
    actions(): Promise<string[]>;
}

/** The consultations harness plus the AI services rebuilt with `AI_PROVIDER=fake`. Call inside `describe`. */
export function useAiDraftsHarness(suite: string): AiDraftsHarness {
    const h = useConsultationsHarness(suite);
    const llm = new ScriptedDraftLlm();
    const bootEnv = getEnv();
    let app: Express;
    let slot = 0;

    const build = (changes: Partial<Env> = {}): Express => {
        container.registerInstance(TOKENS.Env, { ...bootEnv, AI_PROVIDER: "fake" as const, ...changes });
        container.registerInstance(TOKENS.LlmPort, llm);
        container.registerSingleton(TOKENS.AiBudgetService, AiBudgetService);
        container.registerSingleton(TOKENS.AiDraftQueueService, AiDraftQueueService);
        container.registerSingleton(TOKENS.AiDraftsService, AiDraftsService);
        container.registerSingleton(TOKENS.AiAssistController, AiAssistController);
        container.registerSingleton(TOKENS.ConsultationsService, ConsultationsService);
        container.registerSingleton(TOKENS.ConsultationsController, ConsultationsController);
        app = buildTestApps().publicApp;
        return app;
    };

    const send: AiDraftsHarness["send"] = (verb, path, actor = "doctor", payload) => {
        let test = request(app)[verb](path);
        if (actor !== null) test = test.set("Authorization", `Bearer ${h.tokens[actor]}`);
        return payload === undefined ? test : test.send(payload);
    };

    const aiAudits = (): Promise<DraftRow[]> => h.audits("ai_draft.requested", "ai_draft.input_sent", "ai_draft.generated", "ai_draft.failed",
        "ai_draft.skipped", "ai_draft.read", "ai_draft.confirmed", "ai_draft.rejected");

    beforeEach(() => { llm.reset(); build(); });
    afterAll(() => { container.registerInstance(TOKENS.Env, bootEnv); });

    return {
        h, llm, build, send, aiAudits,
        env: () => ({ ...bootEnv, AI_PROVIDER: "fake" }),
        sendAs: (token, verb, path) => request(app)[verb](path).set("Authorization", `Bearer ${token}`),
        summaries: (id, actor = "doctor") => send("post", `/api/consultations/${id}/ai-summaries`, actor),
        list: (id, query = "", actor = "doctor") => send("get", `/api/consultations/${id}/ai-drafts${query}`, actor),
        confirm: (id, actor = "doctor") => send("patch", `/api/ai-drafts/${id}/confirm`, actor),
        reject: (id, actor = "doctor") => send("patch", `/api/ai-drafts/${id}/reject`, actor),
        async book(complaintText = AI_COMPLAINT) {
            const res = await send("post", "/api/consultations", "patient", bookingBody({ complaintText })).set("Idempotency-Key", randomUUID());
            if (res.status !== 201) throw new Error(`booking failed: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body.data.id as number;
        },
        async tick(changes = {}, port = llm, signal = new AbortController().signal) {
            const loop = buildWorkerLoops({
                env: { ...bootEnv, AI_PROVIDER: "fake", ...changes }, db, redis: {} as never, logger, storage: {} as never, identity: {} as never, llm: port,
            }).find((candidate) => candidate.name === "ai-drafts");
            if (loop === undefined) throw new Error("ai-drafts loop missing");
            return loop.tick(signal);
        },
        seedSlot(changes = {}) {
            slot = (slot + 1) % 900;
            const start = Date.now() + 3 * DAY + slot * HOUR;
            return h.seedConsultation({ starts_at: new Date(start), ends_at: new Date(start + 30 * MINUTE), complaint_text: AI_COMPLAINT, ...changes });
        },
        async seedJob(consultationId, changes = {}) {
            const rows = await ownerDb("ai_drafts").insert({
                consultation_id: consultationId, kind: "complaint_parse", status: "pending", is_red_flag: false, attempts: 0, output_rejections: 0,
                next_attempt_at: pastInstant(), requested_by_user_id: PATIENT, ...changes,
            }).returning("id");
            return (rows[0] as { id: number }).id;
        },
        drafts: () => ownerDb("ai_drafts").select("*").orderBy("id"),
        async draft(id) {
            const row: DraftRow | undefined = await ownerDb("ai_drafts").where("id", id).first();
            if (row === undefined) throw new Error(`draft ${id} missing`);
            return row;
        },
        async setDraft(id, changes) { await ownerDb("ai_drafts").where("id", id).update(changes); },
        async actions() { return (await aiAudits()).map((row) => row.action as string); },
    };
}

/** Runs `run` with the root logger at debug, so info and metric lines are captured too. */
export async function capturedAtDebug(run: () => Promise<void>): Promise<ReturnType<typeof captureLogs>> {
    const level = logger as unknown as { level: string };
    const previous = level.level;
    level.level = "debug";
    const logs = captureLogs();
    try {
        await run();
    } finally {
        logs.restore();
        level.level = previous;
    }
    return logs;
}
