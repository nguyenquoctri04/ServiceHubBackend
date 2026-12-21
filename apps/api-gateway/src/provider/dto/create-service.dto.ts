import { ArrayMaxSize, IsBoolean, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, ValidateNested, IsArray, IsEnum, Max, MaxLength, Min } from 'class-validator';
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
  @Min(1, { message: 'Khoảng chu kỳ phải từ 1 trở lên' })
  @Max(3650, { message: 'Khoảng chu kỳ không được vượt quá 3.650' })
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
  @Min(0, { message: 'Mốc từ không được nhỏ hơn 0' })
  @Max(999999999999, { message: 'Mốc từ vượt quá giới hạn cho phép' })
  fromValue: number;

  @Transform(({ value }) => (value === null || value === '' || value === undefined ? undefined : Number(value)))
  @IsNumber()
  @Min(0, { message: 'Mốc đến không được nhỏ hơn 0' })
  @Max(999999999999, { message: 'Mốc đến vượt quá giới hạn cho phép' })
  @IsOptional()
  toValue?: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0, { message: 'Đơn giá không được nhỏ hơn 0' })
  @Max(999999999999, { message: 'Đơn giá vượt quá giới hạn cho phép (tối đa 999.999.999.999)' })
  price: number;
}

export class ServicePriceDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0, { message: 'Giá dịch vụ không được nhỏ hơn 0' })
  @Max(999999999999, { message: 'Giá dịch vụ vượt quá giới hạn cho phép (tối đa 999.999.999.999)' })
  @IsNotEmpty()
  price: number;

  @IsString()
  @MaxLength(100, { message: 'Đơn vị tính tối đa 100 ký tự' })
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
  @ArrayMaxSize(12, { message: 'Mỗi dịch vụ tối đa 12 tệp ảnh và video' })
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  @IsOptional()
  images?: string[];

  @IsArray()
  @IsUUID('loose', { each: true })
  @IsOptional()
  requiredServiceIds?: string[];
}
