import { NextResponse } from 'next/server';
import { CALLBACK_PATH } from './chatgpt-plan.mjs';
import { ChatGptPlanError } from './chatgpt-responses.mjs';

export const PLAN_STATE_COOKIE = 'babok_plan_oauth_state';
export const stateCookieOptions = { httpOnly: true, sameSite: 'lax', path: CALLBACK_PATH } as const;
export const privateHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export function assertPlanRequest(req: { headers: Pick<Headers, 'get' | 'has'> }, origin: string, write = false) {
  const host = new URL(origin).host;
  const forwardedHost = req.headers.get('x-forwarded-host');
  const forwardedProto = req.headers.get('x-forwarded-proto');
  const fetchSite = req.headers.get('sec-fetch-site');
  if (req.headers.get('host') !== host || (forwardedHost && forwardedHost !== host)
    || (forwardedProto && forwardedProto !== 'http') || req.headers.has('forwarded')
    || (write && (req.headers.get('origin') !== origin || (fetchSite !== null && fetchSite !== 'same-origin')))) {
    throw new ChatGptPlanError('Use the configured local 127.0.0.1 address to access ChatGPT plan features.', 403);
  }
}

export function planJson(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: privateHeaders });
}

export function planError(error: unknown) {
  if (error instanceof ChatGptPlanError) return planJson({ error: error.message }, error.status);
  if (error instanceof SyntaxError) return planJson({ error: 'Invalid request or ChatGPT plan state.' }, 400);
  return planJson({ error: 'ChatGPT plan settings could not be loaded or updated.' }, 500);
}
