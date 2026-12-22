import { Inject, Injectable } from '@nestjs/common';
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import { ClientProxy } from '@nestjs/microservices';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { AuditEmitterService } from '../../../shared/audit-emitter.service';

@Injectable()
export class CustomerEkycService {
    constructor(
        @Inject('IDENTITY_SERVICE')
        private readonly identityClient: ClientProxy,

        private readonly proxy: GatewayProxyService,

        private readonly auditEmitter: AuditEmitterService,
    ) {}

    async submitVerification(
        identityId:       string,
        frontImageBuffer: Buffer,
        selfieImageBuffer: Buffer,
        frontImageUrl?:   string,
        selfieImageUrl?:  string,
    ) {
        const result = await this.proxy.send(
            this.identityClient,
            { cmd: CustomerPatterns.SUBMIT_EKYC },
            {
                identityId,
                frontImageBuffer,
                selfieImageBuffer,
                frontImageUrl,
                selfieImageUrl,
            },
        );

        // Fire-and-forget audit — chỉ emit khi eKYC đã được xác thực thành công
        if (result && typeof result === 'object' && (result as any).success === true) {
            this.auditEmitter.emit({
                userId: identityId,
                serviceName: 'identity-service',
                action: 'EKYC_VERIFIED',
                entityType: 'Identity',
                entityId: identityId,
                description: 'Xác thực eKYC thành công (submit)',
            });
        }

        return result;
    }

    async ocrCccd(identityId: string, frontImageBuffer: Buffer) {
        return this.proxy.send(
            this.identityClient,
            { cmd: CustomerPatterns.OCR },
            { identityId, frontImageBuffer },
            70000,
        );
    }

    async verifyFace(
        identityId:        string,
        frontImageBuffer:  Buffer,
        selfieImageBuffer: Buffer,
    ) {
        const result = await this.proxy.send(
            this.identityClient,
            { cmd: CustomerPatterns.VERIFY_FACE },
            { identityId, frontImageBuffer, selfieImageBuffer },
            70000,
        );

        // Fire-and-forget audit — chỉ emit khi xác thực khuôn mặt thành công
        if (result && typeof result === 'object' && (result as any).success === true) {
            this.auditEmitter.emit({
                userId: identityId,
                serviceName: 'identity-service',
                action: 'EKYC_VERIFIED',
                entityType: 'Identity',
                entityId: identityId,
                description: 'Xác thực eKYC thành công (face match)',
            });
        }

        return result;
    }

    async resetEkyc(identityId: string) {
        return this.proxy.send(
            this.identityClient,
            { cmd: CustomerPatterns.EKYC_RESET },
            { identityId },
        );
    }
}
