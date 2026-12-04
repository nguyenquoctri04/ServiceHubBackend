import { Module } from "@nestjs/common";
import { AdminViolationAppealsController } from "./violations.controller";
import { AdminViolationAppealsService } from "./violations.service";

@Module({ controllers: [AdminViolationAppealsController], providers: [AdminViolationAppealsService] })
export class AdminViolationAppealsModule {}
