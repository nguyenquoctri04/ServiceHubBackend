import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreatePropertyDto {
  @IsString()
  @MaxLength(200)
  propertyName: string;

  @IsString()
  @MaxLength(500)
  address: string;

  @IsOptional()
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @IsNumber()
  longitude?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class UpdatePropertyDto {
  @IsOptional() @IsString() @MaxLength(200) propertyName?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsNumber() latitude?: number;
  @IsOptional() @IsNumber() longitude?: number;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
}

export class CreateBlockDto {
  @IsString()
  @MaxLength(100)
  blockName: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class UpdateBlockDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  blockName?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class CreateFloorDto {
  @IsString()
  @MaxLength(100)
  floorName: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class UpdateFloorDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  floorName?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class CreateRoomTypeDto {
  @IsString()
  @MaxLength(100)
  typeName: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Diện tích phải là số hợp lệ (tối đa 2 chữ số thập phân)' })
  @Min(0.01, { message: 'Diện tích phải lớn hơn 0' })
  @Max(99999999, { message: 'Diện tích không được vượt quá 99.999.999 m²' })
  area: number;

  @Type(() => Number)
  @IsInt({ message: 'Sức chứa tối đa phải là số nguyên' })
  @Min(1, { message: 'Sức chứa tối đa phải từ 1 trở lên' })
  @Max(9999, { message: 'Sức chứa tối đa không được vượt quá 9.999 người' })
  maxOccupancy: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE';
}

export class UpdateRoomTypeDto {
  @IsOptional() @IsString() @MaxLength(100) typeName?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.01) @Max(99999999) area?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(9999) maxOccupancy?: number;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
}

export class CreateRoomDto {
  // PostgreSQL accepts UUID-shaped identifiers without an RFC version. Existing
  // seed data uses that form, so preserve shape validation without rejecting it.
  @IsUUID('loose')
  roomTypeId: string;

  @IsUUID('loose')
  floorId: string;

  @IsString()
  @MaxLength(100)
  roomNumber: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'MAINTENANCE'])
  status?: 'ACTIVE' | 'MAINTENANCE';
}

export class UpdateRoomDto {
  @IsOptional() @IsUUID('loose') floorId?: string;
  @IsOptional() @IsUUID('loose') roomTypeId?: string;
  @IsOptional() @IsString() @MaxLength(100) roomNumber?: string;
  @IsOptional() @IsIn(['ACTIVE', 'MAINTENANCE']) status?: 'ACTIVE' | 'MAINTENANCE';
}
