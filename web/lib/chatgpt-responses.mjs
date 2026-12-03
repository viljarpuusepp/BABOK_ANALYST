const MAX_OUTPUT = 2 * 1024 * 1024;

export class ChatGptPlanError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const messages = new Map([
  ['subscription_sharing_usage_limit_exceeded', 'ChatGPT plan usage limit reached. See ChatGPT Settings → Usage.'],
  ['subscription_sharing_user_not_eligible', 'This ChatGPT account or workspace is not eligible for plan usage.'],
  ['subscription_sharing_unsupported_capability', 'The selected model or request is not supported on the ChatGPT plan route.'],
  ['subscription_sharing_invalid_user', 'ChatGPT could not validate the account. Check the connection in AI settings.'],
]);

function upstreamError(status, code, id) {
  const reason = messages.get(code) ?? 'OpenAI did not complete the ChatGPT plan request.';
  const info = [status && `HTTP ${status}`, typeof code === 'string' && /^[a-z0-9_]{1,100}$/i.test(code) && code,
    /^[a-z0-9_-]{1,100}$/i.test(id ?? '') && `request ${id}`].filter(Boolean).join(', ');
  return new ChatGptPlanError(`${reason}${info ? ` (${info})` : ''} No API-key fallback was attempted.`,
    code === 'subscription_sharing_usage_limit_exceeded' ? 429 : status >= 400 && status < 500 ? status : 502);
}

/** @param {Response} response */
export async function assertOpenAiOk(response) {
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  throw upstreamError(response.status, body?.error?.code, response.headers.get('x-request-id'));
}

/** @param {Response} response */
export async function completedText(response) {
  await assertOpenAiOk(response);
  const id = response.headers.get('x-request-id');
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let text = '';
  let bytes = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let frame;
      while ((frame = /\r?\n\r?\n/.exec(pending))) {
        if (frame.index > MAX_OUTPUT) throw new ChatGptPlanError('ChatGPT plan returned an oversized stream event.', 502);
        const event = pending.slice(0, frame.index).split(/\r?\n/)
          .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        pending = pending.slice(frame.index + frame[0].length);
        if (!event || event === '[DONE]') continue;
        const data = JSON.parse(event);
        if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
          bytes += Buffer.byteLength(data.delta);
          if (bytes > MAX_OUTPUT) throw new ChatGptPlanError('ChatGPT plan output exceeded the stage size limit.', 502);
          text += data.delta;
        } else if (data.type === 'response.completed') {
          if (!text.trim()) throw new ChatGptPlanError('The ChatGPT plan model returned no text.', 502);
          return text;
        } else if (['response.failed', 'response.incomplete', 'error'].includes(data.type)) {
          throw upstreamError(null, data.response?.error?.code ?? data.code ?? data.error?.code ?? data.type, id);
        }
      }
      if (pending.length > MAX_OUTPUT) throw new ChatGptPlanError('ChatGPT plan returned an oversized stream event.', 502);
    }
  } catch (error) {
    if (error instanceof ChatGptPlanError) throw error;
    throw new ChatGptPlanError('The ChatGPT plan stream was interrupted or invalid. No API-key fallback was attempted.', 502);
  } finally {
    await reader?.cancel().catch(() => {});
  }
  throw new ChatGptPlanError('The ChatGPT plan stream ended before completion. No API-key fallback was attempted.', 502);
}
