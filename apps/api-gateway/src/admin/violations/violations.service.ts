import { Inject, Injectable } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { ReviewViolationAppealDto } from "./dto/review-violation-appeal.dto";

@Injectable()
export class AdminViolationAppealsService {
  constructor(
    @Inject("CONTRACT_SERVICE") private readonly contractClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
  ) {}

  listPending() {
    return this.secureRpc.send(this.contractClient, { cmd: CustomerPatterns.ADMIN_LIST_VIOLATION_APPEALS }, {});
  }

  review(appealId: string, adminId: string, dto: ReviewViolationAppealDto) {
    return this.secureRpc.send(this.contractClient, { cmd: CustomerPatterns.ADMIN_REVIEW_VIOLATION_APPEAL }, { appealId, adminId, ...dto });
  }

  getDisputeResolution(violationCaseId: string) {
    return this.secureRpc.send(this.contractClient, { cmd: CustomerPatterns.ADMIN_GET_VIOLATION_DISPUTE_RESOLUTION }, { violationCaseId });
  }

  resolveDispute(violationCaseId: string, adminId: string, dto: import("./dto/resolve-violation-dispute.dto").ResolveViolationDisputeDto) {
    return this.secureRpc.send(this.contractClient, { cmd: CustomerPatterns.ADMIN_RESOLVE_VIOLATION_DISPUTE }, { violationCaseId, adminId, ...dto });
  }
}
