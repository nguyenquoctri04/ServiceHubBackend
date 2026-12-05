import { Body, Controller, Get, Param, Patch, UseGuards } from "@nestjs/common";
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from "@app/common";
import { AdminViolationAppealsService } from "./violations.service";
import { ReviewViolationAppealDto } from "./dto/review-violation-appeal.dto";

@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
export class AdminViolationAppealsController {
  constructor(private readonly service: AdminViolationAppealsService) {}

  @Get("api/admin/violation-appeals")
  listPending() {
    return this.service.listPending();
  }

  @Patch("api/admin/violation-appeals/:id")
  review(@CurrentUser("id") adminId: string, @Param("id") appealId: string, @Body() dto: ReviewViolationAppealDto) {
    return this.service.review(appealId, adminId, dto);
  }

  @Get("api/admin/violations/cases/:id/resolution")
  getDisputeResolution(@Param("id") violationCaseId: string) {
    return this.service.getDisputeResolution(violationCaseId);
  }

  @Patch("api/admin/violations/cases/:id/resolution")
  resolveDispute(
    @CurrentUser("id") adminId: string,
    @Param("id") violationCaseId: string,
    @Body() dto: import("./dto/resolve-violation-dispute.dto").ResolveViolationDisputeDto,
  ) {
    return this.service.resolveDispute(violationCaseId, adminId, dto);
  }
}
