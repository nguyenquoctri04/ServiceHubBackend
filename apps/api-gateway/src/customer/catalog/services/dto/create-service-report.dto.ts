import { Transform } from 'class-transformer';
import { IsString, Length } from 'class-validator';

export class CreateServiceReportDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(5, 2000)
  reason: string;
}
