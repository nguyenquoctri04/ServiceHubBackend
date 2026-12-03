import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { AdminDashboardService } from './admin-dashboard.service';

@Controller('api/admin/dashboard')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminDashboardController {
  constructor(private readonly dashboardService: AdminDashboardService) {}

  /** GET /api/admin/dashboard/stats — tổng hợp KPI từ identity, billing, audit */
  @Get('stats')
  getStats() {
    return this.dashboardService.getStats();
  }
}
