import { IsIn } from 'class-validator';

export class UpdateAdminUserStatusDto {
  /** Trạng thái mới: ACTIVE (mở) | SUSPENDED (khóa) */
  @IsIn(['ACTIVE', 'SUSPENDED'])
  status: 'ACTIVE' | 'SUSPENDED';
}
