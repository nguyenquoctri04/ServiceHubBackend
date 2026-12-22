import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import {
    CreateSignatureKeyDto,
    CreateSignatureKeyResponse,
} from "@app/common/dto/customer/signature";
import { Inject, Injectable } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { AuditEmitterService } from "../../../shared/audit-emitter.service";

@Injectable()
export class CustomerKeysService {
    constructor(
        @Inject("SIGNATURE_SERVICE")
        private readonly signatureClient: ClientProxy,

        private readonly proxy: GatewayProxyService,
        private readonly auditEmitter: AuditEmitterService,
    ) {}

    async createKey(
        identityId: string,
        dto: CreateSignatureKeyDto,
        idempotencyKey: string,
    ): Promise<CreateSignatureKeyResponse> {
        const result = await this.proxy.send(
            this.signatureClient,
            {
                cmd: CustomerPatterns.CREATE_SIGNATURE,
            },
            {
                identityId,
                passphrase: dto.passphrase,
                expiresIn: dto.expiresIn,
                idempotencyKey,
            },
        );

        this.auditEmitter.emit({
            userId: identityId,
            serviceName: 'signature-service',
            action: 'CREATE',
            entityType: 'SignatureKey',
            entityId: (result as any)?.id,
            description: `Khởi tạo cặp khóa chữ ký số điện tử cho ${identityId}`,
        });

        return result;
    }
}
