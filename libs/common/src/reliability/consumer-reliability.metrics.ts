import { Injectable } from '@nestjs/common';

@Injectable()
export class ConsumerReliabilityMetrics {
  public ackCount = 0;
  public nackDlqCount = 0;
  public retryHandoffCount = 0;
  public doubleSettlePreventedCount = 0;
  public noAckSkippedCount = 0;
  public unmatchedPatternCount = 0;

  snapshot() {
    return {
      ackCount: this.ackCount,
      nackDlqCount: this.nackDlqCount,
      retryHandoffCount: this.retryHandoffCount,
      doubleSettlePreventedCount: this.doubleSettlePreventedCount,
      noAckSkippedCount: this.noAckSkippedCount,
      unmatchedPatternCount: this.unmatchedPatternCount,
    };
  }
}
