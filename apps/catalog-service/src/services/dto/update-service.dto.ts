import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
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
  @IsUUID('loose')
  roomTypeId?: string;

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
  @IsUUID('loose', { each: true })
  requiredServiceIds?: string[];
}
