import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ServiceBillingRuleDto,
  ServicePriceDto,
  ServiceType,
} from './create-service.dto';

export class UpdateServiceDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsUUID('loose')
  categoryId?: string;

  @IsOptional()
  @IsEnum(ServiceType)
  serviceType?: ServiceType;

  @IsOptional()
  @ValidateNested()
  @Type(() => ServiceBillingRuleDto)
  billingRule?: ServiceBillingRuleDto;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('loose')
  roomTypeId?: string | null;

  @IsOptional()
  @IsBoolean()
  requiresPrepayment?: boolean;

  @IsOptional()
  @IsBoolean()
  requiresContract?: boolean;

  @IsOptional()
  @IsUUID('loose')
  contractTemplateId?: string;

  @IsOptional()
  @IsEnum(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ServicePriceDto)
  prices?: ServicePriceDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  images?: string[];

  @IsOptional()
  @IsArray()
  @IsUUID('loose', { each: true })
  requiredServiceIds?: string[];
}
