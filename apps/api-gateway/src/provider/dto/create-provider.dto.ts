import { Type } from 'class-transformer';
import { IsEmail, IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Min, MaxLength } from 'class-validator';

export enum ProviderTypeEnum {
  PROPERTY_MANAGER = 'PROPERTY_MANAGER',
  EXTERNAL_SERVICE = 'EXTERNAL_SERVICE',
}

export enum BusinessTypeEnum {
  INDIVIDUAL = 'INDIVIDUAL',
  HOUSEHOLD = 'HOUSEHOLD',
  COMPANY = 'COMPANY',
}

/**
 * DTO dùng để đăng ký một provider workspace mới tại API Gateway.
 * Dữ liệu được validate trước khi forward đến Identity Service.
 */
export class CreateProviderDto {
  @IsString()
  @IsNotEmpty()
  providerName: string;

  @IsEnum(ProviderTypeEnum)
  @IsNotEmpty()
  providerType: ProviderTypeEnum;

  @IsEnum(BusinessTypeEnum)
  businessType: BusinessTypeEnum;

  @IsString() @IsNotEmpty() @MaxLength(20)
  phone: string;

  @IsEmail() @MaxLength(150)
  email: string;

  @IsString() @IsNotEmpty() @MaxLength(500)
  address: string;

  @IsOptional() @IsString() @MaxLength(200)
  companyName?: string;

  @IsOptional() @IsString() @MaxLength(30)
  taxCode?: string;

  @IsOptional() @IsString() @MaxLength(50)
  businessLicenseNumber?: string;

  @IsOptional() @IsString() @MaxLength(150)
  representativeName?: string;

  @IsOptional() @IsString() @MaxLength(100)
  representativePosition?: string;

  @Type(() => Number) @IsInt() @Min(1)
  bankId: number;

  @IsString() @Matches(/^\d{6,19}$/)
  numberCard: string;
}
