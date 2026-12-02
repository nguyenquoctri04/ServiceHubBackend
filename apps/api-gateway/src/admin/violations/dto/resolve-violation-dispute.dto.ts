import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

export class ResolveViolationDisputeDto {
  @IsString()
  @IsIn(["WARNING", "REQUEST_CORRECTION", "FINE", "RESTRICT", "TERMINATE_CONTRACT", "NO_ACTION"])
  actionType: string;

  @IsString()
  @MaxLength(4000)
  reason: string;

  @IsNumber()
  @Min(1)
  @Max(1000000000000)
  @IsOptional()
  amount?: number;

  @IsBoolean()
  @IsOptional()
  createRestriction?: boolean;
}
