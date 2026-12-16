import { BadRequestException } from '@nestjs/common';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MediaController } from './media.controller';

describe('MediaController - uploadServiceMedia', () => {
  let controller: MediaController;
  let mediaService: {
    uploadServiceMedia: jest.Mock;
    uploadFile: jest.Mock;
    uploadChatAttachment: jest.Mock;
    uploadViolationEvidence: jest.Mock;
  };
  let providerCache: {
    resolveActiveProvider: jest.Mock;
  };
  const tempFiles: string[] = [];

  const createTempFile = (bytes: Buffer, originalname: string, mimetype: string, size?: number) => {
    const filePath = path.join(os.tmpdir(), `media-spec-${Date.now()}-${Math.random().toString(16).slice(2)}-${originalname}`);
    fs.writeFileSync(filePath, bytes);
    tempFiles.push(filePath);
    return {
      path: filePath,
      originalname,
      mimetype,
      size: size ?? bytes.length,
    };
  };

  const mockUser = {
    id: 'user-1',
    email: 'provider@example.com',
    role: 'PROVIDER',
    providerId: 'provider-uuid-1',
  };

  beforeEach(() => {
    mediaService = {
      uploadServiceMedia: jest.fn(),
      uploadFile: jest.fn(),
      uploadChatAttachment: jest.fn(),
      uploadViolationEvidence: jest.fn(),
    };
    providerCache = {
      resolveActiveProvider: jest.fn().mockResolvedValue('provider-uuid-1'),
    };
    controller = new MediaController(mediaService as any, providerCache as any);
  });

  afterEach(() => {
    for (const filePath of tempFiles.splice(0)) {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
  });

  it('từ chối khi không có file upload', async () => {
    await expect(
      controller.uploadServiceMedia(mockUser, undefined),
    ).rejects.toThrow(BadRequestException);
    expect(mediaService.uploadServiceMedia).not.toHaveBeenCalled();
  });

  it('từ chối file SVG hoặc file giả mạo magic bytes của ảnh', async () => {
    const svgFile = createTempFile(
      Buffer.from('<svg onload="alert(1)"></svg>'),
      'evil.svg',
      'image/svg+xml',
    );
    await expect(
      controller.uploadServiceMedia(mockUser, svgFile),
    ).rejects.toThrow(BadRequestException);

    const spoofedJpg = createTempFile(
      Buffer.from('<html><script>alert(1)</script></html>'),
      'fake.jpg',
      'image/jpeg',
    );
    await expect(
      controller.uploadServiceMedia(mockUser, spoofedJpg),
    ).rejects.toThrow(BadRequestException);
    expect(fs.existsSync(spoofedJpg.path)).toBe(false);
    expect(mediaService.uploadServiceMedia).not.toHaveBeenCalled();
  });

  it('từ chối ảnh vượt quá 10MB và video vượt quá 50MB', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const bigImage = createTempFile(pngHeader, 'large.png', 'image/png', 10 * 1024 * 1024 + 1);
    await expect(
      controller.uploadServiceMedia(mockUser, bigImage),
    ).rejects.toThrow(BadRequestException);

    const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const bigVideo = createTempFile(mp4Header, 'large.mp4', 'video/mp4', 50 * 1024 * 1024 + 1);
    await expect(
      controller.uploadServiceMedia(mockUser, bigVideo),
    ).rejects.toThrow(BadRequestException);
    expect(mediaService.uploadServiceMedia).not.toHaveBeenCalled();
  });

  it('upload ảnh hợp lệ lên Cloudinary theo providerId và xóa file tạm', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validPng = createTempFile(pngHeader, 'room photo.png', 'image/png');
    mediaService.uploadServiceMedia.mockResolvedValue(
      'https://res.cloudinary.com/demo/image/upload/v1/ServiceHub/Services/provider-uuid-1/photo.png',
    );

    const result = await controller.uploadServiceMedia(
      mockUser,
      validPng,
    );

    expect(providerCache.resolveActiveProvider).toHaveBeenCalledWith(mockUser);
    expect(mediaService.uploadServiceMedia).toHaveBeenCalledWith(validPng, 'provider-uuid-1', 'IMAGE');
    expect(result).toEqual({
      url: 'https://res.cloudinary.com/demo/image/upload/v1/ServiceHub/Services/provider-uuid-1/photo.png',
      mediaType: 'IMAGE',
      originalName: 'room_photo.png',
      mimeType: 'image/png',
      size: pngHeader.length,
    });
    expect(fs.existsSync(validPng.path)).toBe(false);
  });

  it('upload video hợp lệ lên Cloudinary với mediaType VIDEO', async () => {
    const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const validMp4 = createTempFile(mp4Header, 'tour.mp4', 'video/mp4');
    mediaService.uploadServiceMedia.mockResolvedValue(
      'https://res.cloudinary.com/demo/video/upload/v1/ServiceHub/Services/provider-uuid-1/tour.mp4',
    );

    const result = await controller.uploadServiceMedia(
      mockUser,
      validMp4,
    );

    expect(mediaService.uploadServiceMedia).toHaveBeenCalledWith(validMp4, 'provider-uuid-1', 'VIDEO');
    expect(result).toEqual({
      url: 'https://res.cloudinary.com/demo/video/upload/v1/ServiceHub/Services/provider-uuid-1/tour.mp4',
      mediaType: 'VIDEO',
      originalName: 'tour.mp4',
      mimeType: 'video/mp4',
      size: mp4Header.length,
    });
    expect(fs.existsSync(validMp4.path)).toBe(false);
  });
});
