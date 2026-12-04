import { IsIn, IsOptional, IsString, MaxLength } from "class-validator";

export class ReviewViolationAppealDto {
  @IsIn(["APPROVED", "REJECTED"])
  decision: "APPROVED" | "REJECTED";

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  resolutionNote?: string;
}
