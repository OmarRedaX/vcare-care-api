import { Router } from "express";
import { userGuard } from "../../lib/auth/user-guard";
import type { Env } from "../../lib/config/types";
import { container } from "../../lib/di/container";
import { TOKENS } from "../../lib/di/tokens";
import { sealRouter } from "../../lib/http/route-pattern";
import { authorize } from "../../lib/rbac/authorize";
import type { ConsultationRowsService } from "../consultations/service/consultation-rows.service";
import type { DoctorsService } from "../doctors/service/doctors.service";
import type { PatientRelationshipChecker } from "../patients/types";
import type { AiAssistController } from "./controller/ai-assist.controller";
import { buildAiAssistPolicies } from "./policies";
import { draftReadLimit, draftReviewLimit, summaryLimits, triageLimits } from "./rate-limits";
import type { AiDraftsService } from "./service/ai-drafts.service";

export function buildAiAssistRouter(): Router {
    const router = Router();
    const controller = container.resolve<AiAssistController>(TOKENS.AiAssistController);
    const env = container.resolve<Env>(TOKENS.Env);
    const p = buildAiAssistPolicies(container.resolve<DoctorsService>(TOKENS.DoctorsService),
        container.resolve<ConsultationRowsService>(TOKENS.ConsultationRowsService), container.resolve<AiDraftsService>(TOKENS.AiDraftsService),
        container.resolve<PatientRelationshipChecker>(TOKENS.PatientRelationship));
    const reviewLimit = draftReviewLimit();

    router.post("/complaint-triages", userGuard(), authorize(p.triage), ...triageLimits(env.AI_TRIAGE_GLOBAL_PER_MINUTE), controller.createTriage);
    router.post("/consultations/:id/ai-summaries", userGuard(), authorize(p.requestSummary), ...summaryLimits(), controller.requestSummary);
    router.get("/consultations/:id/ai-drafts", userGuard(), authorize(p.listDrafts), draftReadLimit(), controller.listDrafts);
    router.patch("/ai-drafts/:id/confirm", userGuard(), authorize(p.confirmDraft), reviewLimit, controller.confirmDraft);
    router.patch("/ai-drafts/:id/reject", userGuard(), authorize(p.rejectDraft), reviewLimit, controller.rejectDraft);
    return sealRouter(router);
}
