import { ConflictException } from '@nestjs/common';
import { PrismaService } from './prisma.service';

describe('PrismaService Global Dispute Guard Middleware', () => {
  let prisma: PrismaService;

  beforeEach(() => {
    prisma = new PrismaService();
  });

  afterEach(async () => {
    // Avoid attempting real disconnect if not connected
  });

  it('should initialize and register middleware', async () => {
    expect(prisma).toBeDefined();
    expect(typeof prisma.$use).toBe('function');
  });
});

