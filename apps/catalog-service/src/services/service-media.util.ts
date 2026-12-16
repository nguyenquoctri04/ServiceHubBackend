import { RpcException } from '@nestjs/microservices';

export const MAX_SERVICE_IMAGES = 10;
export const MAX_SERVICE_VIDEOS = 2;
export const MAX_SERVICE_MEDIA_TOTAL = MAX_SERVICE_IMAGES + MAX_SERVICE_VIDEOS;

const VIDEO_EXT_PATTERN = /\.(mp4|mov|webm|m4v)(\?|$)/i;
const IMAGE_EXT_PATTERN = /\.(jpg|jpeg|png|webp)(\?|$)/i;

/**
 * Checks whether a Cloudinary service media URL points to a video asset.
 */
export function isServiceVideoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return lower.includes('/video/upload/') || VIDEO_EXT_PATTERN.test(lower);
}

/**
 * Picks the first non-video image URL to use as a service card cover thumbnail.
 */
export function pickCoverImageUrl(
  images?: Array<{ imageUrl: string }> | null,
): string | null {
  if (!images || images.length === 0) return null;
  const firstImage = images.find((img) => img?.imageUrl && !isServiceVideoUrl(img.imageUrl));
  return firstImage?.imageUrl ?? null;
}

/**
 * Extracts configured Cloudinary cloud name from explicit env or CLOUDINARY_URL.
 */
export function resolveConfiguredCloudName(
  explicitCloudName?: string | null,
  cloudinaryUrl?: string | null,
): string {
  const direct = (explicitCloudName || '').trim();
  if (direct) return direct;
  const fromUrl = (cloudinaryUrl || '').match(/@([a-zA-Z0-9_-]+)(?:\/|$)/)?.[1] || '';
  return fromUrl.trim();
}

/**
 * Validates Cloudinary HTTPS service media URLs, enforces image/video limits,
 * deduplicates entries, and orders images before videos so cover thumbnails remain images.
 */
export function validateAndNormalizeServiceMedia(
  urls: string[],
  cloudinaryConfig?: { cloudName?: string | null; cloudinaryUrl?: string | null },
): string[] {
  const cloudName = resolveConfiguredCloudName(
    cloudinaryConfig?.cloudName,
    cloudinaryConfig?.cloudinaryUrl,
  );

  const imageUrls: string[] = [];
  const videoUrls: string[] = [];
  const seen = new Set<string>();

  for (const raw of urls) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new RpcException({
        status: 400,
        message: 'Đường dẫn ảnh/video dịch vụ không hợp lệ.',
      });
    }

    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw new RpcException({
        status: 400,
        message: 'Đường dẫn ảnh/video dịch vụ không hợp lệ.',
      });
    }

    if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') {
      throw new RpcException({
        status: 400,
        message: 'Ảnh/video dịch vụ phải được lưu trữ trên Cloudinary.',
      });
    }

    if (cloudName && !parsed.pathname.startsWith(`/${cloudName}/`)) {
      throw new RpcException({
        status: 400,
        message: 'Đường dẫn Cloudinary không thuộc cấu hình hệ thống.',
      });
    }

    const pathnameLower = parsed.pathname.toLowerCase();
    const isCloudinaryImage = pathnameLower.includes('/image/upload/');
    const isCloudinaryVideo = pathnameLower.includes('/video/upload/');

    if (!isCloudinaryImage && !isCloudinaryVideo) {
      throw new RpcException({
        status: 400,
        message: 'Chỉ chấp nhận đường dẫn ảnh hoặc video hợp lệ từ Cloudinary.',
      });
    }

    if (isCloudinaryImage && !IMAGE_EXT_PATTERN.test(pathnameLower) && pathnameLower.endsWith('.svg')) {
      throw new RpcException({
        status: 400,
        message: 'Không hỗ trợ định dạng ảnh SVG.',
      });
    }

    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    if (isCloudinaryVideo) {
      videoUrls.push(normalized);
    } else {
      imageUrls.push(normalized);
    }
  }

  if (imageUrls.length > MAX_SERVICE_IMAGES) {
    throw new RpcException({
      status: 400,
      message: `Mỗi dịch vụ chỉ được tối đa ${MAX_SERVICE_IMAGES} hình ảnh.`,
    });
  }

  if (videoUrls.length > MAX_SERVICE_VIDEOS) {
    throw new RpcException({
      status: 400,
      message: `Mỗi dịch vụ chỉ được tối đa ${MAX_SERVICE_VIDEOS} video.`,
    });
  }

  return [...imageUrls, ...videoUrls];
}
