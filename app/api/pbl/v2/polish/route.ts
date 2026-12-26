import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { callLLM } from '@/lib/ai/llm';
import { apiError, modelAuthorizationResponse } from '@/lib/server/api-response';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';

/**
 * 实时模式的书面整理:输入一段实时对话的 ASR 原文(含语气词、重复、
 * 自我修复),输出书面版——删语气词、理顺句子,不改事实、不加信息。
 *
 * 这是 `polishedContent` 的唯一生产者:气泡先展示与录音一致的原文,
 * 整理回来后才多一个展开。整理失败不重试——原文永远是记录,书面版
 * 只是可读性附件。
 */
const POLISH_SYSTEM = `你在把实时口语对话的转写整理成书面文本。输入是一段现场发言的逐字转写,可能含语气词、重复和自我修复。

规则:
- 删去语气词(嗯、啊、呃、那个、就是、反正)和重复的自我修复
- 理顺句子,补上正确的标点
- 不改事实、不改立场、不改论证顺序;不添加输入里没有的信息;不省略论点
- 保持说话人的第一人称口吻,不写成摘要、不加评注
- 输入本身已经通顺时,原样保留,不为改而改
- 输入只有语气词、没有实义内容时,原样返回输入本身,不写说明
- 只输出整理后的文本本身,不要解释,不要引号,不要括号里的批注`;

export function POST(request: NextRequest) {
  return withRequestServiceCaller(request, () => handle(request));
}

async function handle(request: NextRequest): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) {
    return apiError('INVALID_REQUEST', 400, 'polish requires a non-empty text');
  }
  try {
    const resolved = await resolveModelFromRequest(request, 'pbl-v2-runtime');
    const result = await callLLM(
      {
        model: resolved.model,
        system: POLISH_SYSTEM,
        prompt: text,
      },
      'pbl-v2-polish',
    );
    const polished = result.text.trim();
    if (!polished) {
      return apiError('UPSTREAM_ERROR', 502, 'the model returned no polished text');
    }
    return NextResponse.json({ success: true, text: polished });
  } catch (err) {
    const authorization = modelAuthorizationResponse(err);
    if (authorization) return authorization;
    const message = err instanceof Error ? err.message : String(err);
    return apiError('UPSTREAM_ERROR', 502, message);
  }
}
