import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import { actorFromAuth, AuditRecorder } from "../../../lib/audit/audit";
import type { Env } from "../../../lib/config/types";
import { TOKENS } from "../../../lib/di/tokens";
import type { LlmPort } from "../../../lib/llm/types";
import type { Logger } from "../../../lib/logger/logger";
import type { AuthContext, Clock } from "../../../lib/types/types";
import { emergencyMessageFor, emergencyTextFor } from "../../../pkg/utils/red-flags";
import { SpecialtiesService } from "../../specialties/service/specialties.service";
import { AI_TRIAGE_ENTITY_TYPE, NO_SPECIALTY, TRIAGE_SPECIALTY_LIMIT, triageDisclaimerFor } from "../constants";
import { TriageOutputDto } from "../dto/ai-output.dto";
import { AiAuditAction, AiFeature, Urgency } from "../enums";
import { AiUnavailable } from "../errors";
import { configuredModel, observeLlmCall, readModelOutput } from "../llm-call";
import { buildTriageRequest, TRIAGE_PROMPT_VERSION } from "../prompts/triage.v1";
import type { TriageResult, TriageSpecialty, TriageSuggestion } from "../types";
import { AiBudgetService } from "./ai-budget.service";

/**
 * Live complaint triage (spec 3.2). The keyword rule runs first and answers on its own, with AI off too. Otherwise: audit row and
 * usage counter in one transaction, then the provider call outside it, then re-validation. No complaint text or result is stored
 * and no model-written text is returned.
 */
@injectable()
export class ComplaintTriageService {
    constructor(
        @inject(TOKENS.Db) private readonly db: Knex,
        @inject(TOKENS.AuditRecorder) private readonly audit: AuditRecorder,
        @inject(TOKENS.Env) private readonly env: Env,
        @inject(TOKENS.Clock) private readonly clock: Clock,
        @inject(TOKENS.Logger) private readonly logger: Logger,
        @inject(TOKENS.SpecialtiesService) private readonly specialties: SpecialtiesService,
        @inject(TOKENS.LlmPort) private readonly llm: LlmPort,
        @inject(TOKENS.AiBudgetService) private readonly budget: AiBudgetService,
    ) {}

    async triage(actor: AuthContext, complaintText: string, signal?: AbortSignal): Promise<TriageResult> {
        const disclaimer = triageDisclaimerFor(complaintText);
        const redFlag = emergencyMessageFor(complaintText);
        if (redFlag !== null) {
            this.logger.metric("ai_red_flag_flagged", 1, { source: "keyword" });
            return { urgency: Urgency.Emergency, suggestedSpecialty: null, emergencyMessage: redFlag, disclaimer };
        }
        if (this.env.AI_PROVIDER === "off" || !this.llm.canAttempt()) throw AiUnavailable;

        const specialties = await this.specialties.listActive(TRIAGE_SPECIALTY_LIMIT);
        await this.recordSend(actor);
        const startedAt = this.clock.now();
        const result = await this.llm.generateStructured(buildTriageRequest(complaintText, specialties, signal));
        const suggestion = result.ok ? await this.readOutput(result.data, specialties) : null;
        observeLlmCall(this.logger, AiFeature.Triage, result, suggestion !== null, this.clock.now() - startedAt);
        await this.budget.recordOutcome(AiFeature.Triage, result.usage, suggestion === null);
        if (suggestion === null) throw AiUnavailable;

        const emergency = suggestion.urgency === Urgency.Emergency;
        return {
            urgency: suggestion.urgency,
            suggestedSpecialty: emergency ? null : suggestion.specialty,
            emergencyMessage: emergency ? emergencyTextFor(complaintText) : null,
            disclaimer,
        };
    }

    /** No send without its committed audit row: a failed audit insert rolls back and nothing is sent. */
    private async recordSend(actor: AuthContext): Promise<void> {
        const model = configuredModel(this.env);
        await this.db.transaction(async (trx) => {
            if (await this.budget.isSpent(trx)) throw AiUnavailable;
            await this.audit.record(trx, { actor: actorFromAuth(actor), action: AiAuditAction.TriageRequested, entityType: AI_TRIAGE_ENTITY_TYPE,
                entityId: actor.userId, metadata: { model, promptVersion: TRIAGE_PROMPT_VERSION } });
            await this.budget.recordRequest(trx, AiFeature.Triage);
        });
    }

    /** `null` when the answer is not exactly what was asked for, or names a slug that was not sent. */
    private async readOutput(data: unknown, specialties: readonly TriageSpecialty[]): Promise<TriageSuggestion | null> {
        const output = await readModelOutput(TriageOutputDto, data);
        if (output === null) return null;
        if (output.specialtySlug === NO_SPECIALTY) return { urgency: output.urgency, specialty: null };
        const match = specialties.find((specialty) => specialty.slug === output.specialtySlug);
        return match === undefined ? null : { urgency: output.urgency, specialty: { id: match.id, slug: match.slug, name: match.name } };
    }
}
