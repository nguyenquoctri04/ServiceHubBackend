import { IsString, IsOptional, IsArray, ValidateNested, IsUUID, IsNumber, IsBoolean, ArrayMinSize, IsIn, Max, MaxLength, Min, MinLength, IsInt, IsDateString } from 'class-validator';
import { Type } from 'class-transformer';

export class ContractServiceDto {
  @IsUUID()
  servicePriceId: string;

  @IsNumber()
  @IsOptional()
  quantity?: number;
}

export class CreateContractDto {
  @IsUUID()
  @IsOptional()
  templateId?: string;

  @IsUUID()
  customerId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ContractServiceDto)
  services: ContractServiceDto[];

  @IsArray()
  @IsUUID('4', { each: true })
  @IsOptional()
  termIds?: string[];


  @IsUUID()
  @IsOptional()
  roomId?: string;

  @IsString()
  @IsOptional()
  startDate?: string;

  @IsString()
  @IsOptional()
  endDate?: string;

  @IsOptional()
  requireSignature?: boolean;

  @IsNumber({}, { message: 'Tiền đặt cọc phải là số hợp lệ' })
  @Min(0, { message: 'Tiền đặt cọc không được âm' })
  @Max(999999999999, { message: 'Tiền đặt cọc vượt quá giới hạn cho phép' })
  @IsOptional()
  depositAmount?: number;

  @IsOptional()
  termsParameters?: Record<string, any>;
}

export class UpdateContractDto {
  @IsUUID() @IsOptional() templateId?: string;
  @IsUUID() @IsOptional() roomId?: string;
  @IsString() @IsOptional() startDate?: string;
  @IsString() @IsOptional() endDate?: string;
  @IsBoolean() @IsOptional() requireSignature?: boolean;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ContractServiceDto) @IsOptional()
  services?: ContractServiceDto[];
  @IsArray() @IsUUID('4', { each: true }) @IsOptional() termIds?: string[];
  @IsNumber({}, { message: 'Tiền đặt cọc phải là số hợp lệ' })
  @Min(0, { message: 'Tiền đặt cọc không được âm' })
  @Max(999999999999, { message: 'Tiền đặt cọc vượt quá giới hạn cho phép' })
  @IsOptional()
  depositAmount?: number;
  @IsOptional() termsParameters?: Record<string, any>;
}

export class ContractActionDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class CreateViolationDto {
  @IsUUID() contractId: string;
  @IsString() @MaxLength(1000) description: string;
  @IsString() @IsOptional() @MaxLength(100) violationType?: string;
  @IsArray() @IsString({ each: true }) @IsOptional() evidenceUrls?: string[];
}

export class BlockCustomerDto {
  @IsString() @MaxLength(2000) reason: string;
}

export class RestrictionQueryDto {
  @IsIn(['ACTIVE', 'LIFTED']) @IsOptional() status?: 'ACTIVE' | 'LIFTED';
}

export class ViolationQueryDto {
  @IsIn(['REPORTED', 'REJECTED', 'RESOLVED', 'CANCELLED']) @IsOptional()
  status?: 'REPORTED' | 'REJECTED' | 'RESOLVED' | 'CANCELLED';

  @IsIn(['REPORTED_BY_ME', 'REPORTED_AGAINST_ME']) @IsOptional()
  type?: 'REPORTED_BY_ME' | 'REPORTED_AGAINST_ME';
}

export class CreateViolationAppealDto {
  @IsString() @MaxLength(2000) reason: string;
}

export class ViolationActionDto {
  @IsIn(['WARNING', 'REQUEST_CORRECTION', 'FINE', 'RESTRICT', 'TERMINATE_CONTRACT', 'NO_ACTION'])
  actionType: 'WARNING' | 'REQUEST_CORRECTION' | 'FINE' | 'RESTRICT' | 'TERMINATE_CONTRACT' | 'NO_ACTION';

  @IsString() @MaxLength(2000) description: string;
  @IsBoolean() resolveViolation: boolean;
  @IsBoolean() @IsOptional() createRestriction?: boolean;
  @IsNumber() @IsOptional() amount?: number;
}

export class ContractQueryDto {
  @IsString()
  @IsOptional()
  status?: string;

  @IsString()
  @IsOptional()
  page?: string;

  @IsString()
  @IsOptional()
  limit?: string;
}

export class RenewalRequestQueryDto {
  @IsIn(['ALL', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'])
  @IsOptional()
  status?: string;

  @IsUUID()
  @IsOptional()
  contractId?: string;

  @IsString()
  @IsOptional()
  page?: string;

  @IsString()
  @IsOptional()
  limit?: string;
}

export class ApproveRenewalRequestDto {
  @IsDateString({}, { message: 'Ngày kết thúc gia hạn phải đúng định dạng ISO (YYYY-MM-DD)' })
  @IsOptional()
  approvedEndDate?: string;

  @IsNumber({}, { message: 'Tiền đặt cọc phải là số hợp lệ' })
  @Min(0, { message: 'Tiền đặt cọc không được âm' })
  @Max(999999999999, { message: 'Tiền đặt cọc vượt quá giới hạn cho phép' })
  @IsOptional()
  depositAmount?: number;

  @IsBoolean()
  @IsOptional()
  requireSignature?: boolean;

  @IsString()
  @MaxLength(1000, { message: 'Ghi chú không được vượt quá 1000 ký tự' })
  @IsOptional()
  decisionNote?: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  expectedContractRevision?: number;
}

export class RejectRenewalRequestDto {
  @IsString({ message: 'Vui lòng nhập lý do từ chối gia hạn' })
  @MinLength(5, { message: 'Lý do từ chối phải có ít nhất 5 ký tự' })
  @MaxLength(1000, { message: 'Lý do từ chối không được vượt quá 1000 ký tự' })
  decisionNote: string;
}

export class CreateProactiveRenewalDto {
  @IsDateString({}, { message: 'Ngày kết thúc mới phải đúng định dạng ISO (YYYY-MM-DD)' })
  @IsOptional()
  newEndDate?: string;

  @IsInt()
  @Min(1, { message: 'Số tháng gia hạn tối thiểu là 1 tháng' })
  @Max(60, { message: 'Số tháng gia hạn tối đa là 60 tháng' })
  @IsOptional()
  extensionMonths?: number;

  @IsNumber({}, { message: 'Tiền đặt cọc phải là số hợp lệ' })
  @Min(0, { message: 'Tiền đặt cọc không được âm' })
  @Max(999999999999, { message: 'Tiền đặt cọc vượt quá giới hạn cho phép' })
  @IsOptional()
  depositAmount?: number;

  @IsBoolean()
  @IsOptional()
  requireSignature?: boolean;

  @IsString()
  @MaxLength(1000, { message: 'Ghi chú không được vượt quá 1000 ký tự' })
  @IsOptional()
  note?: string;
}
