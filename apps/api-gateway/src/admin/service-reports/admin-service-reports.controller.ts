import { Body, Controller, Get, Inject, Param, Patch, Query, UseGuards } from "@nestjs/common";
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { ClientProxy } from "@nestjs/microservices";
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { AuditEmitterService } from "../../shared/audit-emitter.service";

@Controller("api/admin/service-reports")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
export class AdminServiceReportsController {
  constructor(
    @Inject("CATALOG_SERVICE") private readonly catalogClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  @Get()
  async list(
    @Query("status") status?: string,
    @Query("type") type?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @CurrentUser("id") adminId?: string,
  ) {
    const result = await this.proxy.send(
      this.catalogClient,
      { cmd: CustomerPatterns.ADMIN_LIST_SERVICE_REPORTS },
      {
        status,
        type,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined },
    );
    this.auditEmitter.emit({
      userId: adminId ?? "",
      serviceName: "admin",
      action: "ADMIN_LIST_SERVICE_REPORTS",
      entityType: "ServiceReport",
      description: "Quản trị viên xem danh sách báo cáo dịch vụ." });
    return result;
  }

  @Get(":id/detail")
  async getServiceDetail(
    @Param("id") reportId: string,
    @CurrentUser("id") adminId: string,
  ) {
    const result = await this.proxy.send(
      this.catalogClient,
      { cmd: CustomerPatterns.ADMIN_GET_SERVICE_REPORT_DETAIL },
      { reportId },
    );
    this.auditEmitter.emit({
      userId: adminId,
      serviceName: "admin",
      action: "ADMIN_VIEW_SERVICE_REPORT_DETAIL",
      entityType: "ServiceReport",
      entityId: reportId,
      description: `Quản trị viên xem chi tiết dịch vụ của báo cáo ${reportId}.` });
    return result;
  }

  @Patch(":id/review")
  async review(
    @Param("id") reportId: string,
    @Body() body: { decision: "APPROVE" | "REJECT"; rejectionReason?: string },
    @CurrentUser("id") adminId: string,
  ) {
    const result = await this.proxy.send(
      this.catalogClient,
      { cmd: CustomerPatterns.ADMIN_REVIEW_SERVICE_REPORT },
      { reportId, ...body },
    );
    this.auditEmitter.emit({
      userId: adminId,
      serviceName: "admin",
      action: `ADMIN_${body.decision}_SERVICE_REPORT`,
      entityType: "ServiceReport",
      entityId: reportId,
      newData: { decision: body.decision, rejectionReason: body.rejectionReason },
      description: `Quản trị viên ${body.decision === "APPROVE" ? "chấp thuận" : "từ chối"} báo cáo dịch vụ ${reportId}.` });
    return result;
  }
}
