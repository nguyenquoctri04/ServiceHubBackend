import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class CreateMeterDto {
  @IsUUID('loose', { message: 'roomId phải là UUID hợp lệ' })
  roomId: string;

  @IsUUID('loose', { message: 'serviceId phải là UUID hợp lệ' })
  serviceId: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'Tên đồng hồ tối đa 120 ký tự' })
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30, { message: 'Đơn vị tính tối đa 30 ký tự' })
  unit?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Chỉ số ban đầu phải là số hợp lệ' })
  @Min(0, { message: 'Chỉ số ban đầu không được âm' })
  @Max(999999999, { message: 'Chỉ số ban đầu không được vượt quá 999.999.999' })
  initialValue?: number;
}
