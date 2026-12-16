import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';
import * as fs from 'node:fs';
import * as streamifier from 'streamifier';

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(private configService: ConfigService) {
    const cloudinaryUrl = this.configService.get<string>('CLOUDINARY_URL');
    if (cloudinaryUrl) {
      process.env.CLOUDINARY_URL = cloudinaryUrl;
      cloudinary.config(true);
    } else {
      this.logger.warn('CLOUDINARY_URL is not set in environment variables');
    }
  }

  async uploadFile(file: any): Promise<string> {
    return this.uploadToFolder(file, 'servicehub');
  }

  async uploadViolationEvidence(file: any, serviceId: string): Promise<string> {
    return this.uploadToFolder(file, `ServiceHub/Violation/${serviceId}`);
  }

  async uploadChatAttachment(file: any): Promise<string> {
    return this.uploadToFolder(file, 'ServiceHub/Conversation');
  }

  async uploadServiceMedia(
    file: any,
    providerId: string,
    mediaType: 'IMAGE' | 'VIDEO',
  ): Promise<string> {
    return this.uploadToFolder(
      file,
      `ServiceHub/Services/${providerId}`,
      mediaType === 'VIDEO' ? 'video' : 'image',
    );
  }

  private async uploadToFolder(
    file: any,
    folder: string,
    resourceType: 'auto' | 'image' | 'video' = 'auto',
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType,
        },
        (error, result) => {
          if (error) {
            this.logger.error('Failed to upload file to Cloudinary', error);
            return reject(error);
          }
          if (!result?.secure_url) {
            return reject(new Error('Cloudinary did not return a secure URL'));
          }
          resolve(result.secure_url);
        },
      );

      const sourceStream = file?.path
        ? fs.createReadStream(file.path)
        : streamifier.createReadStream(file.buffer);
      sourceStream.on('error', (err) => reject(err));
      sourceStream.pipe(uploadStream);
    });
  }
}
