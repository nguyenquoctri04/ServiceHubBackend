import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from "class-validator";

export class ResolveViolationDisputeDto {
  @IsString()
  @IsIn(["WARNING", "REQUEST_CORRECTION", "FINE", "REFUND", "RESTRICT", "TERMINATE_CONTRACT", "NO_ACTION"])
  @IsOptional()
  actionType?: string;

  @IsString()
  @IsIn(["VIOLATION_CONFIRMED", "NO_VIOLATION"])
  @IsOptional()
  finding?: "VIOLATION_CONFIRMED" | "NO_VIOLATION";

  @IsString()
  @IsIn(["CUSTOMER", "PROVIDER"])
  @IsOptional()
  liablePartyType?: "CUSTOMER" | "PROVIDER";

  @IsString()
  @MaxLength(4000)
  reason: string;

  @IsNumber()
  @Min(1)
  @Max(1000000000000)
  @IsOptional()
  amount?: number;

  @IsUUID()
  @IsOptional()
  invoiceId?: string;

  @IsString()
  @IsIn(["PERCENTAGE", "AMOUNT"])
  @IsOptional()
  refundMode?: "PERCENTAGE" | "AMOUNT";

  @IsNumber()
  @Min(0.01)
  @Max(100)
  @IsOptional()
  ratePercent?: number;

  @IsBoolean()
  @IsOptional()
  createRestriction?: boolean;

  /** Số ngày cấm theo ngày lịch Việt Nam. */
  @IsNumber()
  @Min(1)
  @Max(365)
  @IsOptional()
  restrictionDays?: number;

  @IsBoolean()
  @IsOptional()
  terminateContract?: boolean;

  /** Phạm vi áp dụng lệnh hạn chế khi actionType là RESTRICT. */
  @IsString()
  @IsIn(["PLATFORM", "PROVIDER", "SERVICE"])
  @IsOptional()
  restrictionScopeType?: "PLATFORM" | "PROVIDER" | "SERVICE";
}
