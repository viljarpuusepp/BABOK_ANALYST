import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import {
  generateStageDraftFromChat,
  getStageChatHistory,
  sendStageChatMessage,
  startStageInterview,
  StageChatError,
} from '@/lib/stage-chat';
import { isValidProjectId } from '@/lib/project-store';
import { localChatGptPlan } from '@/lib/chatgpt-plan.mjs';
import { assertPlanRequest } from '@/lib/chatgpt-plan-http';
import { ChatGptPlanError } from '@/lib/chatgpt-responses.mjs';

function errorResponse(error: unknown) {
  if (error instanceof StageChatError || error instanceof ChatGptPlanError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return NextResponse.json(
    { error: error instanceof Error ? error.message : 'AI agent request failed' },
    { status: 500 },
  );
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  const { id, n } = await params;
  const stageNumber = Number.parseInt(n, 10);
  if (!isValidProjectId(id) || Number.isNaN(stageNumber)) {
    return NextResponse.json({ error: 'Invalid project or stage' }, { status: 400 });
  }
  try {
    return NextResponse.json({ messages: getStageChatHistory(id, stageNumber) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  const { id, n } = await params;
  const stageNumber = Number.parseInt(n, 10);
  if (!isValidProjectId(id) || Number.isNaN(stageNumber)) {
    return NextResponse.json({ error: 'Invalid project or stage' }, { status: 400 });
  }

  try {
    const plan = localChatGptPlan();
    if (plan) assertPlanRequest(req, plan.origin, true);
    const body = (await req.json()) as { action?: unknown; message?: unknown; provider?: unknown; attachment?: unknown };
    const provider = typeof body.provider === 'string' ? body.provider : undefined;
    const options = { provider, agentRunner: await plan?.stageRunner(provider) };
    const result = body.action === 'generate_draft'
      ? await generateStageDraftFromChat(id, stageNumber, options)
      : body.action === 'start'
        ? await startStageInterview(id, stageNumber, options)
        : await sendStageChatMessage(
            id,
            stageNumber,
            typeof body.message === 'string' ? body.message : '',
            options,
            body.attachment,
          );
    revalidatePath(`/projects/${id}`);
    revalidatePath(`/projects/${id}/stages/${n}`);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
