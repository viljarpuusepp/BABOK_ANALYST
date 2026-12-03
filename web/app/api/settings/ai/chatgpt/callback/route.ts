import { NextRequest, NextResponse } from 'next/server';
import { localChatGptPlan } from '@/lib/chatgpt-plan.mjs';
import { assertPlanRequest, planError, planJson, PLAN_STATE_COOKIE, privateHeaders, stateCookieOptions } from '@/lib/chatgpt-plan-http';
import { ChatGptPlanError } from '@/lib/chatgpt-responses.mjs';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const plan = localChatGptPlan();
  if (!plan) return planJson({ error: 'ChatGPT plan usage is not enabled on this server.' }, 404);
  try {
    assertPlanRequest(req, plan.origin);
  } catch (error) {
    return planError(error);
  }
  const destination = new URL('/settings/ai', plan.origin);
  const stateCookie = req.cookies.get(PLAN_STATE_COOKIE)?.value;
  try {
    await plan.callback(new URL(req.url), stateCookie);
    destination.searchParams.set('chatgpt', 'connected');
  } catch (error) {
    const outcome = error instanceof ChatGptPlanError && error.status === 403 ? 'declined' : 'failed';
    destination.searchParams.set('chatgpt', outcome);
  }
  const response = NextResponse.redirect(destination, { status: 303, headers: privateHeaders });
  if (stateCookie && stateCookie === req.nextUrl.searchParams.get('state')) {
    response.cookies.set(PLAN_STATE_COOKIE, '', { ...stateCookieOptions, maxAge: 0 });
  }
  return response;
}
