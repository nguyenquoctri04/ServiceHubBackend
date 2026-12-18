import { IsEnum, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';

export enum MeterReadingSourceDto {
  MANUAL = 'MANUAL',
  IMAGE = 'IMAGE',
  EXCEL_IMPORT = 'EXCEL_IMPORT'
}

export class CreateMeterReadingDto {
  @IsString()
  meterId: string;

  @ValidateIf((o) => !o.contractId)
  @IsString()
  roomId?: string;

  @ValidateIf((o) => !o.roomId)
  @IsString()
  contractId?: string;

  @IsNumber({}, { message: 'Chỉ số đồng hồ phải là số hợp lệ' })
  @Min(0, { message: 'Chỉ số đồng hồ không được âm' })
  @Max(999999999, { message: 'Chỉ số đồng hồ không được vượt quá 999.999.999' })
  value: number;

  /** Ngày cuối của tháng/kỳ mà chỉ số đại diện; khác với thời điểm hệ thống nhận dữ liệu. */
  @IsOptional()
  @IsString()
  readingDate?: string;

  @IsOptional()
  @IsString()
  imgUrl?: string;

  @IsOptional()
  @IsEnum(MeterReadingSourceDto)
  source?: MeterReadingSourceDto;
}
