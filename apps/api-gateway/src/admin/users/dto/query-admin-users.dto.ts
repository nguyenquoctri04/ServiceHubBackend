import { IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class QueryAdminUsersDto {
  /** Filter theo tên role, e.g. 'CUSTOMER' | 'PROVIDER' | 'ADMIN' */
  @IsOptional()
  @IsString()
  role?: string;

  /** Filter theo status: ACTIVE | SUSPENDED (khóa) */
  @IsOptional()
  @IsIn(['ACTIVE', 'SUSPENDED'])
  status?: 'ACTIVE' | 'SUSPENDED';

  /** Filter theo eKYC verified: 'true' | 'false' */
  @IsOptional()
  @IsString()
  isEkycVerified?: string;

  /** Filter theo trạng thái hồ sơ Provider, ví dụ PENDING hoặc ACTIVE. */
  @IsOptional()
  @IsIn(['PENDING', 'ACTIVE', 'SUSPENDED', 'DISABLE'])
  providerStatus?: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'DISABLE';

  /** Search theo email (partial match) */
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 20;
}
