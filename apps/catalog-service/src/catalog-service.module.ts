import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { PrismaModule } from "./prisma/prisma.module";
import { CategoriesModule } from "./categories/categories.module";
import { ServicesModule } from "./services/services.module";
import { LocationModule } from "./location/location.module";
import { PropertiesModule } from "./property/properties.module";
import { CatalogProjectionsModule } from "./projections/catalog-projections.module";
import { CommonModule, ReliabilityModule } from "@app/common";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ".env" }),
    ScheduleModule.forRoot(),
    CommonModule.forRoot({
      serviceName: "CATALOG_SERVICE_NAME",
      secretEnv: "CATALOG_SERVICE_SECRET",
    }),
    ReliabilityModule,
    PrismaModule,
    CategoriesModule,
    ServicesModule,
    LocationModule,
    PropertiesModule,
    CatalogProjectionsModule,
  ],
  controllers: [],
  providers: [],
})
export class CatalogServiceModule { }
