import { Module } from "@nestjs/common";
import { AdminServiceReportsController } from "./admin-service-reports.controller";

@Module({ controllers: [AdminServiceReportsController] })
export class AdminServiceReportsModule {}
