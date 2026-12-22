import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { CurrentUser, JwtAuthGuard, RequireFreshAuth, Roles, RolesGuard } from "@app/common";
import { FreshAuthGuard } from "../../auth/fresh-auth.guard";
import { AdminViolationAppealsService } from "./violations.service";
import { ReviewViolationAppealDto } from "./dto/review-violation-appeal.dto";
import { TriggerDisputeAiDto } from "./dto/trigger-dispute-ai.dto";
import { AuditEmitterService } from "../../shared/audit-emitter.service";

@Controller()
@UseGuards(JwtAuthGuard, RolesGuard, FreshAuthGuard)
@Roles("ADMIN")
export class AdminViolationAppealsController {
  constructor(
    private readonly service: AdminViolationAppealsService,
    private readonly auditEmitter: AuditEmitterService,
  ) { }

  @Get("api/admin/violation-appeals")
  listPending() {
    return this.service.listPending();
  }

  @Patch("api/admin/violation-appeals/:id")
  @RequireFreshAuth()
  review(@CurrentUser("id") adminId: string, @Param("id") appealId: string, @Body() dto: ReviewViolationAppealDto) {
    return this.service.review(appealId, adminId, dto);
  }

  @Get("api/admin/violations/cases/:id/resolution")
  getDisputeResolution(@Param("id") violationCaseId: string) {
    return this.service.getDisputeResolution(violationCaseId);
  }

  @Patch("api/admin/violations/cases/:id/resolution")
  @RequireFreshAuth()
  async resolveDispute(
    @CurrentUser("id") adminId: string,
    @Param("id") violationCaseId: string,
    @Body() dto: import("./dto/resolve-violation-dispute.dto").ResolveViolationDisputeDto,
  ) {
    const result = await this.service.resolveDispute(violationCaseId, adminId, dto);
    if (result?.aiDossierDecision) {
      this.auditEmitter.emit({
        userId: adminId,
        serviceName: "contract-service",
        action: "OTHER",
        entityType: "ViolationCase",
        entityId: violationCaseId,
        newData: {
          event: "AI_DISPUTE_HUMAN_OVERRIDE_RECORDED",
          aiDossierDecision: result.aiDossierDecision,
          actionType: dto.actionType,
        },
        description: `Ghi nhận đối soát phán quyết AI (${result.aiDossierDecision}) cho hồ sơ ${violationCaseId}`,
      });
    }
    return result;
  }

  @Post("api/admin/violations/cases/:caseId/ai-dossier")
  async triggerAiDossier(
    @CurrentUser("id") adminId: string,
    @Param("caseId", new ParseUUIDPipe()) caseId: string,
    @Body() dto: TriggerDisputeAiDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.triggerAiDossier(caseId, adminId, dto);
    if (result?.aiAnalysisStatus === "READY_FOR_REVIEW") {
      res.status(HttpStatus.OK);
    } else {
      res.status(HttpStatus.ACCEPTED);
    }
    this.auditEmitter.emit({
      userId: adminId,
      serviceName: "contract-service",
      action: "OTHER",
      entityType: "ViolationCase",
      entityId: caseId,
      newData: {
        event: "AI_DISPUTE_DOSSIER_TRIGGERED",
        status: result?.aiAnalysisStatus,
        includeEvidenceImages: Boolean(dto?.includeEvidenceImages),
      },
      description: `Admin kích hoạt phân tích AI tranh chấp cho hồ sơ ${caseId}`,
    });
    return result;
  }

  @Post("api/admin/violations/cases/:caseId/ai-dossier/draft-resolution")
  @HttpCode(HttpStatus.OK)
  async draftAiResolution(
    @CurrentUser("id") adminId: string,
    @Param("caseId", new ParseUUIDPipe()) caseId: string,
  ) {
    const result = await this.service.draftAiResolution(caseId, adminId);
    this.auditEmitter.emit({
      userId: adminId,
      serviceName: "contract-service",
      action: "OTHER",
      entityType: "ViolationCase",
      entityId: caseId,
      newData: {
        event: "AI_DISPUTE_DRAFT_RESOLUTION_CREATED",
      },
      description: `Admin tạo dự thảo biên bản hòa giải AI cho hồ sơ ${caseId}`,
    });
    return result;
  }

  @Post("api/admin/violations/cases/:caseId/ai-dossier/dismiss")
  @HttpCode(HttpStatus.OK)
  async dismissAiDossier(
    @CurrentUser("id") adminId: string,
    @Param("caseId", new ParseUUIDPipe()) caseId: string,
    @Body("reason") reason?: string,
  ) {
    const result = await this.service.dismissAiDossier(caseId, adminId, reason);
    this.auditEmitter.emit({
      userId: adminId,
      serviceName: "contract-service",
      action: "OTHER",
      entityType: "ViolationCase",
      entityId: caseId,
      newData: {
        event: "AI_DISPUTE_DOSSIER_DISMISSED",
      },
      description: `Admin bác bỏ gợi ý AI cho hồ sơ ${caseId}`,
    });
    return result;
  }
}
