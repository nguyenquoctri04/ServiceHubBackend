import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { MetersService } from './meters.service';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { CreateMeterDto } from '@app/common/dto/billing/create-meter.dto';
import { UpdateMeterDto } from '@app/common/dto/billing/update-meter.dto';
import { CreateMeterReadingDto } from '@app/common/dto/billing/create-meter-reading.dto';
import { OcrMeterDto } from '@app/common/dto/billing/ocr-meter.dto';
import { OcrConfirmDto } from '@app/common/dto/billing/ocr-confirm.dto';
import { ExcelImportConfirmDto } from '@app/common/dto/billing/excel-import-confirm.dto';
import { ExcelRowDto } from './dto/meter.dto';

@Controller()
export class MetersController {
  constructor(private readonly service: MetersService) {}

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_FIND })
  async findMeters(
    @Payload() payload: { providerId: string; page?: string; limit?: string; roomId?: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    return this.service.findMeters(payload);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_CREATE })
  async createMeter(
    @Payload() payload: { providerId: string; createdBy: string; dto: CreateMeterDto },
  ) {
    return this.service.createMeter(payload.providerId, payload.createdBy, payload.dto);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_UPDATE })
  async updateMeter(
    @Payload() payload: { providerId: string; meterId: string; dto: UpdateMeterDto },
  ) {
    return this.service.updateMeter(payload.providerId, payload.meterId, payload.dto);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_GROUPED })
  async findGroupedMeters(@Payload() payload: { providerId: string; roomIds: string[]; month: number; year: number; contractIdsByRoom?: Record<string, string> }) {
    return this.service.findGroupedMeters(payload.providerId, payload.roomIds, payload.month, payload.year, payload.contractIdsByRoom);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_READING_CREATE })
  async createManualReading(@Payload() payload: { providerId: string; recordedBy: string; dto: CreateMeterReadingDto }) {
    return this.service.createMeterReading(payload.providerId, payload.dto, payload.recordedBy, 'MANUAL');
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_READING_CANCEL })
  async cancelReading(@Payload() payload: { providerId: string; readingId: string }) {
    return this.service.cancelReading(payload.providerId, payload.readingId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_OCR })
  async processOcr(@Payload() payload: { providerId: string; dto: OcrMeterDto }) {
    return this.service.processOcr(payload.dto.imgUrl);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_OCR_CONFIRM })
  async confirmOcr(@Payload() payload: { providerId: string; recordedBy: string; dto: OcrConfirmDto }) {
    return this.service.createMeterReading(payload.providerId, payload.dto, payload.recordedBy, 'IMAGE');
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_IMPORT_PREVIEW })
  async previewImport(@Payload() payload: { providerId: string; rows: ExcelRowDto[] }) {
    return this.service.previewImport(payload.providerId, payload.rows);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_IMPORT_CONFIRM })
  async confirmImport(@Payload() payload: { providerId: string; recordedBy: string; dto: ExcelImportConfirmDto }) {
    return this.service.confirmImport(payload.providerId, payload.dto.rows, payload.recordedBy);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.METERS_DASHBOARD_STATS })
  async getMeterStats(@Payload() payload: { providerId: string }) {
    return this.service.getMeterDashboardStats(payload.providerId);
  }
}
