import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class UpdateMeterDto {
  @IsOptional()
  @IsUUID('loose', { message: 'roomId phải là UUID hợp lệ' })
  roomId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'Tên đồng hồ tối đa 120 ký tự' })
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30, { message: 'Đơn vị tính tối đa 30 ký tự' })
  unit?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'], { message: 'Trạng thái đồng hồ không hợp lệ' })
  status?: 'ACTIVE' | 'INACTIVE';
}
