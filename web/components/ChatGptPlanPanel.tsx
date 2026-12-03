'use client';

import { useState } from 'react';

export interface ChatGptPlanStatus {
  active: string | null;
  model: string | null;
  planEnabled: boolean;
  accounts: Array<{ clientId: string; email: string | null; connected: boolean; plan: boolean }>;
}

type Model = { slug: string; name: string };
const button = 'rounded-lg border border-slate-400 px-3 py-2 text-sm font-medium disabled:opacity-50';
const notices: Record<string, string> = {
  connected: 'ChatGPT sign-in completed. Load models and choose one to enable plan routing.',
  declined: 'ChatGPT authorization was not granted. No billing route was changed.',
  failed: 'ChatGPT sign-in could not be completed. Start a new sign-in and check your account permissions.',
};

async function action<T>(body: object): Promise<T> {
  const res = await fetch('/api/settings/ai/chatgpt', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error ?? 'ChatGPT plan request failed.');
  return result;
}

export function ChatGptPlanPanel({ status, setStatus, outcome }: {
  status: ChatGptPlanStatus;
  setStatus: (status: ChatGptPlanStatus) => void;
  outcome?: string;
}) {
  const [models, setModels] = useState<Model[] | null>(null);
  const [chosen, setChosen] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(outcome && Object.hasOwn(notices, outcome) ? notices[outcome] : '');
  const active = status.accounts.find((account) => account.clientId === status.active);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try { await task(); } catch (error) {
      setError(error instanceof Error ? error.message : 'ChatGPT plan request failed.');
    } finally { setBusy(false); }
  }

  function connect(clientId: string | null, consent = false) {
    void run(async () => {
      const { url } = await action<{ url: string }>({ action: 'connect', clientId, consent });
      window.location.assign(url);
    });
  }

  function selectModel(model: string | null) {
    void run(async () => {
      const result = await action<ChatGptPlanStatus>({ action: 'select', model, clientId: status.active });
      if (result.active !== status.active) {
        setModels(null);
        setChosen('');
      }
      setStatus(result);
      setNotice(model === null ? 'Web stages will use API-key routing.' : 'ChatGPT plan routing enabled for web stages.');
    });
  }

  return (
    <section className="card-base space-y-4 p-6" aria-labelledby="chatgpt-plan-heading">
      <h2 id="chatgpt-plan-heading" className="text-lg font-semibold">ChatGPT plan</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Sign in and choose an eligible model to send stage interviews and draft generation to OpenAI using your ChatGPT plan.
        Plan failures do not fall back to API-key billing. <a className="link-subtle underline" href="https://chatgpt.com/settings/usage">Manage ChatGPT usage</a>.
      </p>
      <p className="text-sm font-medium">Current route: {status.planEnabled ? `ChatGPT plan · ${status.model ?? 'choose a model'}` : 'API keys'}</p>
      {active ? <p className="text-sm">Active account: {active.email ?? 'ChatGPT account'} · {active.clientId.slice(-12)}
        {!active.connected ? ' (sign in again)' : !active.plan ? ' (plan permission not granted)' : ''}</p> : null}
      {error ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p> : null}
      {notice ? <p role="status" className="text-sm">{notice}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" data-oai-siwc-button="" className={`${button} bg-black text-white`} disabled={busy} onClick={() => connect(null)}>
          Continue with ChatGPT{status.accounts.length ? ' (add account)' : ''}
        </button>
        {active && !active.plan && active.connected ? (
          <button type="button" className={button} disabled={busy} onClick={() => connect(active.clientId, true)}>Enable ChatGPT plan usage</button>
        ) : null}
        {active ? <button type="button" className={button} disabled={busy} onClick={() => void run(async () => {
          const result = await action<ChatGptPlanStatus & { revoked: boolean }>({ action: 'signOut', clientId: active.clientId });
          setStatus(result); setModels(null); setChosen('');
          setNotice(result.revoked ? 'Signed out. API-key routing restored.' : 'Signed out locally. Remote revocation was not confirmed; disconnect BABOK in ChatGPT Settings.');
        })}>Sign out and use API keys</button> : null}
      </div>
      {status.accounts.length ? (
        <ul className="flex flex-wrap gap-2">
          {status.accounts.map((account) => (
            <li key={account.clientId}>
              <button type="button" className={button} disabled={busy} onClick={() => connect(account.clientId)}>
                {account.clientId === status.active ? 'Sign in again:' : 'Continue as'} {account.email ?? 'ChatGPT account'} · {account.clientId.slice(-12)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        {active?.plan ? <button type="button" className={button} disabled={busy} onClick={() => void run(async () => {
          const result = await action<{ models: Model[] }>({ action: 'models', clientId: active.clientId });
          setModels(result.models);
          setChosen(result.models.find(({ slug }) => slug === status.model)?.slug ?? '');
          if (!result.models.length) setNotice('No models are available to this ChatGPT account.');
        })}>Load ChatGPT models</button> : null}
        {active?.plan && models?.length ? (
          <>
            <label className="flex flex-col gap-1 text-sm">
              ChatGPT model
              <select className="rounded-lg border border-slate-400 bg-transparent p-2" value={chosen} disabled={busy} onChange={(event) => setChosen(event.target.value)}>
                <option value="">Choose a model</option>
                {models.map(({ slug, name }) => <option key={slug} value={slug}>{name}</option>)}
              </select>
            </label>
            <button type="button" className={button} disabled={busy || !chosen} onClick={() => selectModel(chosen)}>Use ChatGPT plan for web stages</button>
          </>
        ) : null}
        {status.planEnabled ? <button type="button" className={button} disabled={busy} onClick={() => selectModel(null)}>Use API-key routing instead</button> : null}
      </div>
    </section>
  );
}
