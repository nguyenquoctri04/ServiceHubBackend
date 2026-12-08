import { IsIn, IsOptional, IsString, MaxLength } from "class-validator";

export class ResolveViolationDisputeDto {
  @IsString()
  @IsIn(["VIOLATION_CONFIRMED", "NO_VIOLATION"])
  finding: "VIOLATION_CONFIRMED" | "NO_VIOLATION";

  @IsString()
  @IsIn(["CUSTOMER", "PROVIDER"])
  @IsOptional()
  liablePartyType?: "CUSTOMER" | "PROVIDER";

  @IsString()
  @MaxLength(4000)
  reason: string;
}
