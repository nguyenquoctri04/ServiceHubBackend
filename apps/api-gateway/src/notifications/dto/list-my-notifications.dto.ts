import { Transform, Type } from "class-transformer";
import { IsBoolean, IsOptional, IsPositive, Max } from "class-validator";

export class ListMyNotificationsDto {
  @IsOptional()
  @Type(() => Number)
  @IsPositive()
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsPositive()
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === "string" ? value.toLowerCase() === "true" : value,
  )
  @IsBoolean()
  unreadOnly?: boolean;
}
