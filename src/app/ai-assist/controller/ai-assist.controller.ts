import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { requireAuth } from "../../../lib/auth/require-auth";
import { TOKENS } from "../../../lib/di/tokens";
import { NotFound } from "../../../lib/error/errors";
import { abortOnClientClose } from "../../../lib/http/abort-on-client-close";
import { sendSuccess } from "../../../lib/http/response";
import { assertEmptyBody, validateBody, validateQuery } from "../../../lib/validation/validate";
import { parsePositiveId } from "../../../pkg/utils/id";
import { ComplaintTriageRequestDto, ListAiDraftsQueryDto } from "../dto/ai-assist.request.dto";
import { AiDraftResponseDto, ComplaintTriageResponseDto } from "../dto/ai-assist.response.dto";
import type { AiDraftsService } from "../service/ai-drafts.service";
import type { ComplaintTriageService } from "../service/complaint-triage.service";

/** validate -> service -> render. A non-numeric path id is `404` (the ownership resolver already answered, this narrows the type). */
@injectable()
export class AiAssistController {
    constructor(
        @inject(TOKENS.ComplaintTriageService) private readonly triage: ComplaintTriageService,
        @inject(TOKENS.AiDraftsService) private readonly drafts: AiDraftsService,
    ) {}

    createTriage = async (req: Request, res: Response): Promise<void> => {
        const auth = requireAuth(req);
        const dto = await validateBody(ComplaintTriageRequestDto, req.body);
        const result = await this.triage.triage(auth, dto.complaintText, abortOnClientClose(res));
        sendSuccess(res, ComplaintTriageResponseDto.from(result));
    };

    requestSummary = async (req: Request, res: Response): Promise<void> => {
        const auth = requireAuth(req);
        const consultationId = pathId(req.params.id);
        assertEmptyBody(req.body);
        const draft = await this.drafts.requestSummary(auth, consultationId);
        sendSuccess(res, AiDraftResponseDto.from(draft, auth.role), { status: 202 });
    };

    listDrafts = async (req: Request, res: Response): Promise<void> => {
        const auth = requireAuth(req);
        const consultationId = pathId(req.params.id);
        const query = await validateQuery(ListAiDraftsQueryDto, req.query);
        const page = await this.drafts.list(auth, consultationId, query);
        sendSuccess(res, page.items.map((draft) => AiDraftResponseDto.from(draft, auth.role)), { meta: { ...page.meta } });
    };

    confirmDraft = async (req: Request, res: Response): Promise<void> => {
        const auth = requireAuth(req);
        const id = pathId(req.params.id);
        assertEmptyBody(req.body);
        sendSuccess(res, AiDraftResponseDto.from(await this.drafts.confirm(auth, id), auth.role));
    };

    rejectDraft = async (req: Request, res: Response): Promise<void> => {
        const auth = requireAuth(req);
        const id = pathId(req.params.id);
        assertEmptyBody(req.body);
        sendSuccess(res, AiDraftResponseDto.from(await this.drafts.reject(auth, id), auth.role));
    };
}

function pathId(value: unknown): number {
    const id = parsePositiveId(value);
    if (id === undefined) throw NotFound;
    return id;
}
