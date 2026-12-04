import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

export class QueryTamperAlertsDto {
  @IsOptional()
  @IsIn(['AWAITING_APPROVAL', 'SUCCEEDED', 'ALL'])
  status?: 'AWAITING_APPROVAL' | 'SUCCEEDED' | 'ALL' = 'AWAITING_APPROVAL';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class ResolveTamperDto {
  @IsIn(['UNFREEZE', 'TERMINATE'])
  resolution: 'UNFREEZE' | 'TERMINATE';

  @IsOptional()
  @IsUUID()
  executionId?: string;

  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  reason: string;
}
