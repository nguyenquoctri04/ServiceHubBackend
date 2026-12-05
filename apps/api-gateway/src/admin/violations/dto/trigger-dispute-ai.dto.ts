import { IsBoolean, IsNumber, IsOptional, Max, Min } from 'class-validator';

export class TriggerDisputeAiDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000000000)
  claimedAmount?: number;

  @IsOptional()
  @IsBoolean()
  includeEvidenceImages?: boolean;
}
