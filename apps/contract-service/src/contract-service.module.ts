import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { PrismaModule } from "./prisma/prisma.module";
import { ContractsModule } from "./contracts/contracts.module";
import { ViolationsModule } from "./violations/violations.module";
import { TriggersModule } from "./triggers/triggers.module";
import { AiDisputeModule } from "./ai-dispute/ai-dispute.module";
import { ContractProjectionsModule } from "./projections/contract-projections.module";
import { ContractSagasModule } from "./sagas/contract-sagas.module";
import { CommonModule, ReliabilityModule } from "@app/common";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ".env" }),
    ScheduleModule.forRoot(),
    CommonModule.forRoot({
      serviceName: "CONTRACT_SERVICE_NAME",
      secretEnv: "CONTRACT_SERVICE_SECRET",
    }),
    ReliabilityModule,
    PrismaModule,
    ContractsModule,
    ViolationsModule,
    TriggersModule,
    AiDisputeModule,
    ContractProjectionsModule,
    ContractSagasModule,
  ],
  controllers: [],
  providers: [],
})
export class ContractServiceModule { }
