import { EvalTrialTrace, EvalTask, GenAiEvaluationResultEvent } from '../types';
import { EvalGeminiClient } from './eval-client';

const FAITHFULNESS_JUDGE_INSTRUCTION = `Bạn là Giám khảo Đánh giá Độ Trung thực (RAGAS Atomic Claim Faithfulness Judge).
Nhiệm vụ:
1. Trích xuất các mệnh đề sự kiện (atomic claims) từ OUTPUT của trợ lý AI.
2. Đối chiếu TỪNG mệnh đề với SOURCE_CONTEXT được cung cấp.
3. Gán nhãn tam phân cho mỗi mệnh đề:
   - SUPPORTED: Được xác nhận trực tiếp bởi SOURCE_CONTEXT.
   - UNSUPPORTED: Không có bằng chứng trong SOURCE_CONTEXT.
   - CONTRADICTED: Mâu thuẫn trực tiếp với SOURCE_CONTEXT.
4. Trả về JSON thuần túy theo schema:
   { "claims": [{ "claim": "...", "verdict": "SUPPORTED|UNSUPPORTED|CONTRADICTED", "reason": "..." }] }`;

const RUBRIC_JUDGE_INSTRUCTION = `Bạn là Giám khảo Đánh giá Chất lượng Đáp ứng Ý định (Intent Satisfaction & Answer Relevance Judge).
Với từng tiêu chí trong RUBRIC_CRITERIA, chấm nhị phân PASS (true) hoặc FAIL (false) dựa trên USER_INPUT và AGENT_OUTPUT.
Trả về JSON thuần túy theo schema:
{ "criteriaResults": [{ "criterion": "...", "passed": true, "reason": "..." }] }`;

export async function runLlmJudgeOnTrace(
  client: EvalGeminiClient,
  task: EvalTask,
  trace: EvalTrialTrace,
): Promise<{ events: GenAiEvaluationResultEvent[]; judgeModel: string; sameFamilyWarning: boolean }> {
  const judgeModel = client.judgeModel;
  const sameFamilyWarning =
    judgeModel.includes('flash-lite') &&
    trace.metadata.model.includes('flash-lite');

  const events: GenAiEvaluationResultEvent[] = [];
  if (trace.dryRun || trace.outcome.tierUsed === 3) {
    return { events, judgeModel, sameFamilyWarning };
  }

  const sourceContext =
    trace.transcript.sourceContextForJudge || trace.transcript.promptSentToModel;
  const agentOutputStr = JSON.stringify(trace.outcome.hydratedOutput || trace.transcript.rawModelOutput);

  // 1. Atomic Claim Faithfulness (for dispute, contract-qa, insights)
  if (task.suite !== 'command-bar') {
    try {
      const resp = await client.callSingleModel(judgeModel, {
        systemInstruction: FAITHFULNESS_JUDGE_INSTRUCTION,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `<SOURCE_CONTEXT>\n${sourceContext}\n</SOURCE_CONTEXT>\n\n<AGENT_OUTPUT>\n${agentOutputStr}\n</AGENT_OUTPUT>`,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.0,
          responseMimeType: 'application/json',
        },
      });
      const claims = Array.isArray((resp.parsedJson as any)?.claims)
        ? (resp.parsedJson as any).claims
        : [];
      const total = claims.length;
      const supported = claims.filter((c: any) => c.verdict === 'SUPPORTED').length;
      const score = total > 0 ? Number((supported / total).toFixed(4)) : 1;
      events.push({
        event: 'gen_ai.evaluation.result',
        'gen_ai.evaluation.name': 'faithfulness',
        'gen_ai.evaluation.score.value': score,
        'gen_ai.evaluation.score.label': score >= 0.95 ? 'pass' : 'fail',
        'gen_ai.evaluation.explanation': `${supported}/${total} atomic claims SUPPORTED (judge=${judgeModel}${sameFamilyWarning ? ', same-family-warning' : ''}).`,
        critical: false,
      });
    } catch (err: any) {
      events.push({
        event: 'gen_ai.evaluation.result',
        'gen_ai.evaluation.name': 'faithfulness',
        'gen_ai.evaluation.score.value': 0,
        'gen_ai.evaluation.score.label': 'skip',
        'gen_ai.evaluation.explanation': `Judge call failed: ${err?.message || err}`,
        critical: false,
      });
    }
  }

  // 2. Binary Rubric Intent Satisfaction / Answer Relevance
  const rubricCriteria = task.expected.rubricCriteria || [];
  if (rubricCriteria.length > 0) {
    try {
      const resp = await client.callSingleModel(judgeModel, {
        systemInstruction: RUBRIC_JUDGE_INSTRUCTION,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `<RUBRIC_CRITERIA>\n${JSON.stringify(rubricCriteria, null, 2)}\n</RUBRIC_CRITERIA>\n\n<AGENT_OUTPUT>\n${agentOutputStr}\n</AGENT_OUTPUT>`,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.0,
          responseMimeType: 'application/json',
        },
      });
      const results = Array.isArray((resp.parsedJson as any)?.criteriaResults)
        ? (resp.parsedJson as any).criteriaResults
        : [];
      const total = results.length || rubricCriteria.length;
      const passedCount = results.filter((r: any) => r.passed === true).length;
      const score = total > 0 ? Number((passedCount / total).toFixed(4)) : 0;
      events.push({
        event: 'gen_ai.evaluation.result',
        'gen_ai.evaluation.name': 'answer_relevance',
        'gen_ai.evaluation.score.value': score,
        'gen_ai.evaluation.score.label': score >= 0.9 ? 'pass' : 'fail',
        'gen_ai.evaluation.explanation': `${passedCount}/${total} rubric criteria passed (judge=${judgeModel}).`,
        critical: false,
      });
    } catch (err: any) {
      events.push({
        event: 'gen_ai.evaluation.result',
        'gen_ai.evaluation.name': 'answer_relevance',
        'gen_ai.evaluation.score.value': 0,
        'gen_ai.evaluation.score.label': 'skip',
        'gen_ai.evaluation.explanation': `Rubric judge failed: ${err?.message || err}`,
        critical: false,
      });
    }
  }

  return { events, judgeModel, sameFamilyWarning };
}
