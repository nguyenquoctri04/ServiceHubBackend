import { IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

export enum SearchMode {
  AUTO = 'auto',
  LEXICAL = 'lexical',
  SEMANTIC = 'semantic',
}

export class UniversalSearchQueryDto {
  @IsString()
  @MaxLength(200)
  q!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 10;

  @IsOptional()
  @IsEnum(SearchMode)
  mode?: SearchMode = SearchMode.AUTO;
}

export interface FastResultItem {
  type:
    | 'CONTRACT'
    | 'INVOICE'
    | 'ROOM'
    | 'PROPERTY'
    | 'SERVICE'
    | 'CUSTOMER'
    | 'VIOLATION';
  id: string;
  title: string;
  subtitle: string;
  route: string;
}

export interface QuickActionItem {
  id: string;
  title: string;
  route: string;
}

export interface ActionIntent {
  title: string;
  targetRoute: string;
}

export interface AiSummaryResult {
  isAiTriggered: boolean;
  answer?: string;
  actionIntent?: ActionIntent;
  error?: 'RATE_LIMITED' | 'AI_UNAVAILABLE' | 'DISABLED';
}

export interface UniversalSearchResponse {
  query: string;
  fastResults: FastResultItem[];
  quickActions: QuickActionItem[];
  aiSummary: AiSummaryResult;
}
