// @ts-nocheck
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { ServicesService } from './services.service';
import { LocationService } from '../location/location.service';
import { PrismaService } from '../prisma/prisma.service';
import { SecureRpcService } from '@app/common';
import { ServiceType, CalculationMethod, BillingFrequency, BillingIntervalUnit } from './dto/create-service.dto';

describe('ServicesService', () => {
  let service: ServicesService;
  let prismaService: any;
  let locationService: any;
  let identityClient: any;
  let secureRpc: any;
  let configService: any;

  beforeEach(async () => {
    prismaService = {
      $transaction: jest.fn((cb) => cb(prismaService)),
      service: {
        create: jest.fn().mockResolvedValue({ id: 'service-1' }),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn(),
      },
      category: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue({ id: 'cat-1' }),
      },
      roomType: { findFirst: jest.fn() },
      serviceRequirement: { createMany: jest.fn(), deleteMany: jest.fn() },
      serviceImage: { create: jest.fn(), deleteMany: jest.fn() },
      servicePrice: {
        create: jest.fn(),
      },
      serviceBillingRule: {
        findFirst: jest.fn().mockResolvedValue({ id: 'rule-1' }),
        create: jest.fn().mockResolvedValue({ id: 'rule-1' }),
      },
      $queryRaw: jest.fn(),
    };

    locationService = {
      geocode: jest.fn(),
      getDistanceKm: jest.fn(),
    };

    identityClient = {
      send: jest.fn(),
    };

    secureRpc = {
      send: jest.fn(),
    };

    configService = {
      get: jest.fn((key) => {
        if (key === 'EXTERNAL_SERVICE_DISTANCE_WARNING_KM') return '5';
        return null;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ServicesService,
        { provide: PrismaService, useValue: prismaService },
        { provide: LocationService, useValue: locationService },
        { provide: ConfigService, useValue: configService },
        { provide: 'IDENTITY_SERVICE', useValue: identityClient },
        { provide: SecureRpcService, useValue: secureRpc },
      ],
    }).compile();

    service = module.get<ServicesService>(ServicesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('chỉ trả về danh mục từ nguồn dữ liệu thật theo thứ tự tên', async () => {
    prismaService.category.findMany.mockResolvedValue([{ id: 'cat-1', name: 'Điện' }]);

    await expect(service.findCategories()).resolves.toEqual([{ id: 'cat-1', name: 'Điện' }]);
    expect(prismaService.category.findMany).toHaveBeenCalledWith({
      select: { id: true, name: true, description: true },
      orderBy: { name: 'asc' },
    });
  });

  it('không cho cập nhật dịch vụ không thuộc provider đang hoạt động', async () => {
    prismaService.service.findFirst.mockResolvedValue(null);

    await expect(service.updateService('provider-1', 'service-1', { name: 'Tên mới' }))
      .rejects.toThrow(RpcException);
    expect(prismaService.service.update).not.toHaveBeenCalled();
  });

  it('tìm chi tiết dịch vụ bằng điều kiện id và providerId', async () => {
    prismaService.service.findFirst.mockResolvedValue(null);

    await expect(service.findOneService('provider-1', 'service-1')).rejects.toThrow(RpcException);
    expect(prismaService.service.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'service-1', providerId: 'provider-1' },
    }));
  });

  // Note: Tests for cross-service validation (external service, property distances) 
  // were removed because validation was moved to the BFF layer in API Gateway.
  it('không gọi cross-service validation do đã dời sang BFF', async () => {
    secureRpc.send.mockResolvedValue({ providerType: 'PROPERTY_MANAGER' });
    
    await service.createService('provider-1', {
      name: 'Test',
      categoryId: 'cat-1',
      address: '123 Test St',
      serviceType: ServiceType.NORMAL,
      billingRule: {
        calculationMethod: CalculationMethod.FIXED,
        billingFrequency: BillingFrequency.ONE_TIME,
        billingIntervalUnit: BillingIntervalUnit.MONTH,
      },
      prices: [],
    });

    expect(locationService.geocode).not.toHaveBeenCalled();
    expect(prismaService.service.create).toHaveBeenCalled();
  });

  it('lưu ảnh và video Cloudinary khi tạo dịch vụ, sắp xếp ảnh trước video', async () => {
    prismaService.service.findFirst.mockResolvedValue({ id: 'service-1', images: [] });
    const videoUrl = 'https://res.cloudinary.com/demo/video/upload/v1/ServiceHub/Services/p1/intro.mp4';
    const imageUrl = 'https://res.cloudinary.com/demo/image/upload/v1/ServiceHub/Services/p1/cover.jpg';

    await service.createService('provider-1', {
      name: 'Dọn phòng',
      categoryId: 'cat-1',
      serviceType: ServiceType.NORMAL,
      contractTemplateId: 'tpl-1',
      billingRule: {
        calculationMethod: CalculationMethod.FIXED,
        billingFrequency: BillingFrequency.ONE_TIME,
        billingIntervalUnit: BillingIntervalUnit.MONTH,
      },
      prices: [],
      images: [videoUrl, imageUrl, imageUrl],
    });

    expect(prismaService.serviceImage.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        serviceId: 'service-1',
        imageUrl,
        displayOrder: 0,
      }),
    });
    expect(prismaService.serviceImage.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        serviceId: 'service-1',
        imageUrl: videoUrl,
        displayOrder: 1,
      }),
    });
    expect(prismaService.serviceImage.create).toHaveBeenCalledTimes(2);
  });

  it('từ chối URL media không thuộc Cloudinary hoặc vượt quá giới hạn ảnh/video', async () => {
    await expect(
      service.createService('provider-1', {
        name: 'Test',
        categoryId: 'cat-1',
        serviceType: ServiceType.NORMAL,
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.FIXED,
          billingFrequency: BillingFrequency.ONE_TIME,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
        },
        prices: [],
        images: ['https://evil.example.com/payload.jpg'],
      }),
    ).rejects.toThrow(RpcException);

    const tooManyVideos = [
      'https://res.cloudinary.com/demo/video/upload/v1/a.mp4',
      'https://res.cloudinary.com/demo/video/upload/v1/b.mp4',
      'https://res.cloudinary.com/demo/video/upload/v1/c.mp4',
    ];
    await expect(
      service.createService('provider-1', {
        name: 'Test',
        categoryId: 'cat-1',
        serviceType: ServiceType.NORMAL,
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.FIXED,
          billingFrequency: BillingFrequency.ONE_TIME,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
        },
        prices: [],
        images: tooManyVideos,
      }),
    ).rejects.toThrow(RpcException);

    expect(prismaService.service.create).not.toHaveBeenCalled();
  });

  it('cập nhật danh sách ảnh và video khi chỉnh sửa dịch vụ', async () => {
    prismaService.service.findFirst.mockResolvedValue({
      id: 'service-1',
      address: '123 Test St',
      billingRuleId: 'rule-1',
      name: 'Dọn phòng',
      description: 'Mô tả',
      status: 'ACTIVE',
    });

    const newImg = 'https://res.cloudinary.com/demo/image/upload/v2/ServiceHub/Services/p1/new.webp';
    const newVid = 'https://res.cloudinary.com/demo/video/upload/v2/ServiceHub/Services/p1/new.mp4';

    await service.updateService('provider-1', 'service-1', {
      images: [newImg, newVid],
    });

    expect(prismaService.serviceImage.deleteMany).toHaveBeenCalledWith({
      where: { serviceId: 'service-1' },
    });
    expect(prismaService.serviceImage.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({ serviceId: 'service-1', imageUrl: newImg, displayOrder: 0 }),
    });
    expect(prismaService.serviceImage.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({ serviceId: 'service-1', imageUrl: newVid, displayOrder: 1 }),
    });
  });

  it('từ chối gắn roomTypeId cho dịch vụ đính kèm (ADDITION)', async () => {
    await expect(
      service.createService('provider-1', {
        name: 'Điện sinh hoạt',
        categoryId: 'cat-1',
        serviceType: ServiceType.ADDITION,
        roomTypeId: 'rt-1',
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.METERED,
          billingFrequency: BillingFrequency.RECURRING,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
        },
        prices: [],
      }),
    ).rejects.toThrow(RpcException);
  });

  it('tự động bật usageSource=true khi calculationMethod là METERED và cho phép QUANTITY + usageSource=true', async () => {
    await service.createService('provider-1', {
      name: 'Điện sinh hoạt',
      categoryId: 'cat-1',
      serviceType: ServiceType.ADDITION,
      contractTemplateId: 'tpl-1',
      billingRule: {
        calculationMethod: CalculationMethod.METERED,
        billingFrequency: BillingFrequency.RECURRING,
        billingIntervalUnit: BillingIntervalUnit.MONTH,
      },
      prices: [{ price: 3800, unit: 'kWh' }],
    });

    expect(prismaService.serviceBillingRule.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        calculationMethod: CalculationMethod.METERED,
        billingFrequency: BillingFrequency.RECURRING,
        usageSource: true,
      }),
    });

    await service.createService('provider-1', {
      name: 'Nước sinh hoạt',
      categoryId: 'cat-1',
      serviceType: ServiceType.ADDITION,
      contractTemplateId: 'tpl-1',
      billingRule: {
        calculationMethod: CalculationMethod.QUANTITY,
        billingFrequency: BillingFrequency.RECURRING,
        billingIntervalUnit: BillingIntervalUnit.MONTH,
        usageSource: true,
      },
      prices: [{ price: 22000, unit: 'm³' }],
    });

    expect(prismaService.serviceBillingRule.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        calculationMethod: CalculationMethod.QUANTITY,
        billingFrequency: BillingFrequency.RECURRING,
        usageSource: true,
      }),
    });
  });

  it('từ chối dịch vụ METERED/usageSource dùng chu kỳ ONE_TIME hoặc FIXED bật usageSource/bậc thang', async () => {
    await expect(
      service.createService('provider-1', {
        name: 'Điện một lần',
        categoryId: 'cat-1',
        serviceType: ServiceType.ADDITION,
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.METERED,
          billingFrequency: BillingFrequency.ONE_TIME,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
        },
        prices: [{ price: 3800, unit: 'kWh' }],
      }),
    ).rejects.toThrow(RpcException);

    await expect(
      service.createService('provider-1', {
        name: 'Dịch vụ sai rule',
        categoryId: 'cat-1',
        serviceType: ServiceType.ADDITION,
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.FIXED,
          billingFrequency: BillingFrequency.RECURRING,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
          usageSource: true,
        },
        prices: [{ price: 100000, unit: 'tháng' }],
      }),
    ).rejects.toThrow(RpcException);

    await expect(
      service.createService('provider-1', {
        name: 'Giá cố định có bậc thang',
        categoryId: 'cat-1',
        serviceType: ServiceType.ADDITION,
        contractTemplateId: 'tpl-1',
        billingRule: {
          calculationMethod: CalculationMethod.FIXED,
          billingFrequency: BillingFrequency.RECURRING,
          billingIntervalUnit: BillingIntervalUnit.MONTH,
        },
        prices: [{ price: 100000, unit: 'tháng', tiers: [{ fromValue: 0, price: 100000 }] }],
      }),
    ).rejects.toThrow(RpcException);
  });
});
