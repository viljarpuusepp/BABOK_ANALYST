import { localChatGptPlan } from '@/lib/chatgpt-plan.mjs';
import { assertPlanRequest, planError, planJson, PLAN_STATE_COOKIE, stateCookieOptions } from '@/lib/chatgpt-plan-http';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  const plan = localChatGptPlan();
  if (!plan) return planJson({ error: 'ChatGPT plan usage is not enabled on this server.' }, 404);
  try {
    assertPlanRequest(req, plan.origin);
    return planJson(await plan.status());
  } catch (error) {
    return planError(error);
  }
}

export async function POST(req: Request) {
  const plan = localChatGptPlan();
  if (!plan) return planJson({ error: 'ChatGPT plan usage is not enabled on this server.' }, 404);
  try {
    assertPlanRequest(req, plan.origin, true);
    const raw = await req.text();
    if (raw.length > 4096) return planJson({ error: 'ChatGPT plan request is too large.' }, 413);
    const body = JSON.parse(raw);
    if (body?.action === 'connect' && (body.clientId === null || typeof body.clientId === 'string')) {
      const { url, state } = await plan.begin(body.clientId, body.consent === true);
      const response = planJson({ url });
      response.cookies.set(PLAN_STATE_COOKIE, state, { ...stateCookieOptions, maxAge: 600 });
      return response;
    }
    if (body?.action === 'models' && typeof body.clientId === 'string') {
      return planJson({ models: await plan.models(body.clientId) });
    }
    if (body?.action === 'select' && (body.clientId === null || typeof body.clientId === 'string')
      && (body.model === null || typeof body.model === 'string')) {
      await plan.selectModel(body.model, body.clientId);
      return planJson(await plan.status());
    }
    if (body?.action === 'signOut' && typeof body.clientId === 'string') {
      const revoked = await plan.signOut(body.clientId);
      return planJson({ ...await plan.status(), revoked });
    }
    return planJson({ error: 'Invalid ChatGPT plan action.' }, 400);
  } catch (error) {
    return planError(error);
  }
}
