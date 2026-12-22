import { Injectable, OnModuleInit, OnModuleDestroy, ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client-contract';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();

    // Middleware bảo vệ toàn cục: Ngăn chặn thay đổi trạng thái hợp đồng khi đang đóng băng tranh chấp
    this.$use(async (params, next) => {
      if (params.model === 'Contract' && ['update', 'updateMany'].includes(params.action)) {
        const updateData = params.args?.data;
        // Kết thúc hợp đồng được phép khi đang đóng băng, nhưng không tự xóa cờ:
        // freeze reason vẫn cần được admin/compliance giải phóng riêng.
        if (!['TERMINATED', 'CANCELLED'].includes(updateData?.status) && updateData?.status && updateData?.isExecutionPaused !== false) {
          const contractId = params.args?.where?.id;
          if (typeof contractId === 'string') {
            const current = await this.contract.findUnique({
              where: { id: contractId },
              select: { isExecutionPaused: true },
            });
            if (current?.isExecutionPaused) {
              throw new ConflictException(
                'Hợp đồng đang trong quá trình phong tỏa giải quyết tranh chấp/khiếu nại. Không thể thay đổi trạng thái.',
              );
            }
          }
        }
      }
      return next(params);
    });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
