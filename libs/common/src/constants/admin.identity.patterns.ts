export class AdminIdentityPatterns {
  /** Admin — danh sách Identity (filter role/status/isEkycVerified/search + pagination) */
  public static readonly ADMIN_USERS_FIND_ALL = 'admin.identities.findAll';
  /** Admin — chi tiết 1 Identity (documents + verifications) */
  public static readonly ADMIN_USERS_FIND_ONE = 'admin.identities.findOne';
  /** Admin — khóa/mở tài khoản (ACTIVE/SUSPENDED) */
  public static readonly ADMIN_USERS_UPDATE_STATUS = 'admin.identities.updateStatus';
  /** Admin — thống kê Identity theo role/status/isEkycVerified (dashboard) */
  public static readonly ADMIN_USERS_STATS = 'admin.identities.getStats';
}
