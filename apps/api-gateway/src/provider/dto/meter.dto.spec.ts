import 'reflect-metadata';
import { validate } from 'class-validator';
import { CreateMeterDto } from '@app/common/dto/billing/create-meter.dto';
import { UpdateMeterDto } from '@app/common/dto/billing/update-meter.dto';
import { DashboardRoomsQueryDto, GroupedMeterQueryDto, MeterQueryDto } from './meter.dto';
import { CreateRoomDto } from './property.dto';

describe('DashboardRoomsQueryDto', () => {
  it('accepts a UUID-shaped property identifier stored by the existing schema', async () => {
    const dto = Object.assign(new DashboardRoomsQueryDto(), {
      propertyId: '64000000-0000-0000-0000-000000000001',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('rejects a property identifier that is not UUID-shaped', async () => {
    const dto = Object.assign(new DashboardRoomsQueryDto(), {
      propertyId: 'not-a-property-id',
    });

    await expect(validate(dto)).resolves.toHaveLength(1);
  });
});

describe('GroupedMeterQueryDto', () => {
  it('accepts the UUID-shaped property identifier used by existing meter data', async () => {
    const dto = Object.assign(new GroupedMeterQueryDto(), {
      propertyId: '64000000-0000-0000-0000-000000000001',
      month: 8,
      year: 2026,
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('continues to reject a malformed property identifier', async () => {
    const dto = Object.assign(new GroupedMeterQueryDto(), {
      propertyId: 'not-a-property-id',
      month: 8,
      year: 2026,
    });

    await expect(validate(dto)).resolves.toHaveLength(1);
  });
});

describe('CreateRoomDto', () => {
  it('accepts UUID-shaped room hierarchy identifiers used by existing seed data', async () => {
    const dto = Object.assign(new CreateRoomDto(), {
      floorId: '65000000-0000-0000-0000-000000000001',
      roomTypeId: '66000000-0000-0000-0000-000000000001',
      roomNumber: 'P.101',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('continues to reject malformed room hierarchy identifiers', async () => {
    const dto = Object.assign(new CreateRoomDto(), {
      floorId: 'invalid-floor',
      roomTypeId: 'invalid-room-type',
      roomNumber: 'P.101',
    });

    await expect(validate(dto)).resolves.toHaveLength(2);
  });
});

describe('CreateMeterDto / UpdateMeterDto / MeterQueryDto', () => {
  it('accepts valid roomId and serviceId for CreateMeterDto', async () => {
    const dto = Object.assign(new CreateMeterDto(), {
      roomId: '6b000000-0000-4000-8000-000000000001',
      serviceId: '61000000-0000-4000-8000-000000000002',
      name: 'Đồng hồ Điện P.101',
      unit: 'kWh',
      initialValue: 100,
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('rejects negative initialValue and invalid UUIDs in CreateMeterDto', async () => {
    const dto = Object.assign(new CreateMeterDto(), {
      roomId: 'bad-room',
      serviceId: 'bad-service',
      initialValue: -5,
    });

    await expect(validate(dto)).resolves.toHaveLength(3);
  });

  it('validates UpdateMeterDto status and MeterQueryDto roomId', async () => {
    const updateDto = Object.assign(new UpdateMeterDto(), {
      status: 'INACTIVE',
      name: 'Đồng hồ cũ',
    });
    const queryDto = Object.assign(new MeterQueryDto(), {
      roomId: '6b000000-0000-4000-8000-000000000001',
      status: 'ACTIVE',
    });

    await expect(validate(updateDto)).resolves.toHaveLength(0);
    await expect(validate(queryDto)).resolves.toHaveLength(0);
  });
});
