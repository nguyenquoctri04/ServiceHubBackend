import { ArrayMaxSize, IsBoolean, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, ValidateNested, IsArray, IsEnum, MaxLength, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';

export enum ServiceType {
  NORMAL = 'NORMAL',
  ADDITION = 'ADDITION',
}

export enum CalculationMethod {
  FIXED = 'FIXED',
  QUANTITY = 'QUANTITY',
  METERED = 'METERED',
}

export enum BillingFrequency {
  ONE_TIME = 'ONE_TIME',
  RECURRING = 'RECURRING',
}

export enum BillingIntervalUnit {
  DAY = 'DAY',
  WEEK = 'WEEK',
  MONTH = 'MONTH',
  YEAR = 'YEAR',
}

export class ServiceBillingRuleDto {
  @IsEnum(CalculationMethod)
  @IsNotEmpty()
  calculationMethod: CalculationMethod;

  @IsEnum(BillingFrequency)
  @IsNotEmpty()
  billingFrequency: BillingFrequency;

  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  billingIntervalValue?: number;

  @IsEnum(BillingIntervalUnit)
  @IsNotEmpty()
  billingIntervalUnit: BillingIntervalUnit;

  @IsBoolean()
  @IsOptional()
  usageSource?: boolean;
}

export class ServicePriceTierDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  fromValue: number;

  @Transform(({ value }) => (value === null || value === '' || value === undefined ? undefined : Number(value)))
  @IsNumber()
  @Min(0)
  @IsOptional()
  toValue?: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price: number;
}

export class ServicePriceDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsNotEmpty()
  price: number;

  @IsString()
  @IsNotEmpty()
  unit: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ServicePriceTierDto)
  @IsOptional()
  tiers?: ServicePriceTierDto[];
}

export class CreateServiceDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsUUID('loose')
  @IsNotEmpty()
  categoryId: string;

  @IsEnum(ServiceType)
  @IsNotEmpty()
  serviceType: ServiceType;

  @ValidateNested()
  @Type(() => ServiceBillingRuleDto)
  @IsNotEmpty()
  billingRule: ServiceBillingRuleDto;

  @IsString()
  @IsOptional()
  description?: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsBoolean()
  @IsOptional()
  confirmDistanceWarning?: boolean;

  @IsUUID('loose')
  @IsOptional()
  roomTypeId?: string;

  @IsBoolean()
  @IsOptional()
  requiresPrepayment?: boolean;

  @IsBoolean()
  @IsOptional()
  requiresContract?: boolean;

  @IsUUID('loose')
  @IsNotEmpty({ message: 'Vui lòng chọn mẫu hợp đồng cho dịch vụ' })
  contractTemplateId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ServicePriceDto)
  prices: ServicePriceDto[];

  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  @IsOptional()
  images?: string[];

  @IsArray()
  @IsUUID('loose', { each: true })
  @IsOptional()
  requiredServiceIds?: string[];
}
