import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { callLLM } from '@/lib/ai/llm';
import { apiError, modelAuthorizationResponse } from '@/lib/server/api-response';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
import { trimmedPBLText } from '@/lib/pbl/v2/readers';

/**
 * PBL v2 排练模式 — 提词生成(苏晚清的发言支持)。
 *
 * 输入是许洁刚落地的话轮 + 学习者角色卡摘要;输出两档:
 *  - `cue`:最多 3 条「可以谈什么」的要点(每行一条)——提示不代笔
 *  - `script`:1 到 3 句可以直接照着读的台词(第一人称、学习者口吻)
 *
 * 复用 `pbl-v2-runtime` 槽(和 polish 同一策略):提词是运行时行为,
 * 不是生成管线的阶段,不进 LLM_STAGES。
 */

const LEARNER_ROLE_MAX_CHARS = 400;

const CUE_SYSTEM = `你是选题论证会答辩者的提词器。答辩者刚听到主持人的话,你需要提示她接下来可以谈什么。
要求:
- 最多 3 条要点,每行一条,不编号不加符号
- 每条不超过 20 字
- 提示「可以谈什么」:定性方向、教材依据、实务材料三类里选最有用的
- 不是逐字稿,不写完整句子,不替她组织语言`;

const SCRIPT_SYSTEM = `你是选题论证会答辩者的台词代笔。答辩者刚听到主持人的话,你需要写她接下来要说的话。
要求:
- 1 到 3 句,一段话,可以直接照着读
- 第一人称,符合答辩者的人设(资历、口吻、立场)
- 每句不超过 40 字,总长不超过 100 字
- 回应主持人的问题,带一点实务经验的分量,不空`;

export function POST(request: NextRequest) {
  return withRequestServiceCaller(request, () => handle(request));
}

async function handle(request: NextRequest): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    mode?: unknown;
    trigger?: unknown;
    learnerRole?: unknown;
    learnerName?: unknown;
  } | null;
  const mode = body?.mode;
  if (mode !== 'cue' && mode !== 'script') {
    return apiError('INVALID_REQUEST', 400, 'mode must be "cue" or "script"');
  }
  const trigger = trimmedPBLText(body?.trigger);
  if (!trigger) {
    return apiError('INVALID_REQUEST', 400, 'prompter requires a non-empty trigger');
  }
  const learnerRole = trimmedPBLText(body?.learnerRole).slice(0, LEARNER_ROLE_MAX_CHARS);
  const learnerName = trimmedPBLText(body?.learnerName);
  const system = [
    mode === 'cue' ? CUE_SYSTEM : SCRIPT_SYSTEM,
    learnerRole ? `答辩者是谁:${learnerRole}` : '',
    learnerName ? `她的名字:${learnerName}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const resolved = await resolveModelFromRequest(request, 'pbl-v2-runtime');
    const result = await callLLM(
      {
        model: resolved.model,
        system,
        prompt: `主持人刚说:「${trigger.slice(0, 1200)}」`,
      },
      'pbl-v2-prompter',
    );
    if (mode === 'cue') {
      const cues = result.text
        .split('\n')
        .map((line) => line.replace(/^\s*(?:[-•*]|\d+[.、])\s*/, '').trim())
        .filter((line) => line !== '')
        .slice(0, 3);
      if (cues.length === 0) {
        return apiError('UPSTREAM_ERROR', 502, 'the model returned no cues');
      }
      return NextResponse.json({ success: true, mode, cues });
    }
    const script = result.text.trim();
    if (!script) {
      return apiError('UPSTREAM_ERROR', 502, 'the model returned no script');
    }
    return NextResponse.json({ success: true, mode, script });
  } catch (err) {
    const authorization = modelAuthorizationResponse(err);
    if (authorization) return authorization;
    const message = err instanceof Error ? err.message : String(err);
    return apiError('UPSTREAM_ERROR', 502, message);
  }
}
