import { Router } from "express";
import { buildAdminDoctorsRouter } from "./app/admin-doctors/routes";
import { buildAiAssistRouter } from "./app/ai-assist/routes";
import { buildAvailabilityRouter } from "./app/availability/routes";
import { buildAuditRouter } from "./app/audit/routes";
import { buildConsultationsRouter } from "./app/consultations/routes";
import { buildDoctorsRouter } from "./app/doctors/routes";
import { buildHelpArticlesRouter } from "./app/help-articles/routes";
import { buildPatientsRouter } from "./app/patients/routes";
import { buildRecordAttachmentsRouter } from "./app/record-attachments/routes";
import { buildRecordsRouter } from "./app/records/routes";
import { buildSchedulesRouter } from "./app/schedules/routes";
import { buildSessionsRouter } from "./app/sessions/routes";
import { buildSpecialtiesRouter } from "./app/specialties/routes";
import { buildVerificationRouter } from "./app/verification/routes";

/** Prefixes whose every response is `Cache-Control: no-store`; `app.ts` applies it before body parsing. */
export const NO_STORE_PREFIXES: readonly string[] = ["/api/patients", "/api/consultations", "/api/records", "/api/admin", "/api/audit-logs", "/api/complaint-triages", "/api/ai-drafts"];

/** Prefixes whose every response is `Cache-Control: private, no-cache` (per-audience, non-clinical content); `app.ts` applies it before body parsing. */
export const PRIVATE_NO_CACHE_PREFIXES: readonly string[] = ["/api/help-articles"];

/** Public module routers are mounted here (under `/api`). Health is mounted separately in `app.ts`. */
export function buildPublicRoutes(): Router {
    const router = Router();
    router.use(buildSpecialtiesRouter());
    router.use(buildDoctorsRouter());
    // Self-owned `/doctors/me/*` schedule routes: before any `GET /doctors/:doctorUserId` discovery router (availability).
    router.use(buildSchedulesRouter());
    router.use(buildVerificationRouter());
    // After the doctors/schedules routers and before any future `GET /doctors/:doctorUserId` discovery router.
    router.use(buildAdminDoctorsRouter());
    router.use(buildAvailabilityRouter());
    router.use(buildAuditRouter());
    // Self-owned `/patients/me`: before any future `GET /patients/:patientUserId` (consultations) so `me` is never captured.
    router.use(buildPatientsRouter());
    // Sessions first: its literals `/consultations/waiting-room` and `/consultations/calendar` must precede `GET /consultations/:id`.
    router.use(buildSessionsRouter());
    router.use(buildConsultationsRouter());
    // AI assist: `/complaint-triages` and `/ai-drafts/:id` are their own paths; the draft routes under `/consultations/:id` are longer than `GET /consultations/:id`.
    router.use(buildAiAssistRouter());
    // Records last: `/consultations/:id/record` and `/patients/:patientUserId/records` are distinct paths from the routers above.
    router.use(buildRecordsRouter());
    // Attachments after the records router: longer paths under `/records/:id/attachments`, no collision with `/records/:id`.
    router.use(buildRecordAttachmentsRouter());
    // Help articles: one collection and one `/:id` path, no sibling literal under `/help-articles`, so the position is free.
    router.use(buildHelpArticlesRouter());
    return router;
}
