import { expect, it } from 'vitest';
import { codexEnvironment, codexFiles } from './index.js';
const raw = JSON.stringify({ auth_mode:"chatgpt", tokens: { id_token: 'synthetic-id', access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', account_id: 'synthetic-account' }, last_refresh: '2020-01-01T00:00:00Z', extra: { preserved: true } });
const ctx = { home:'/home/devbox', base: { OPENAI_API_KEY:'inherited' } };
it('preserves renewable native login byte for byte including last_refresh', () => {
  expect(codexFiles({ mode:'direct', credentials: { codexAuthJson:raw } },ctx)['/home/devbox/.codex/auth.json']).toBe(raw);
});
it('rejects API-only input and nonrenewable placeholders', () => {
  expect(() => codexEnvironment({mode:'direct',credentials:{openaiApiKey:'synthetic'}},ctx)).toThrow(/renewable/);
  expect(() => codexFiles({mode:'direct',credentials:{codexAuthJson:raw.replace('synthetic-refresh','devbox-no-refresh')}},ctx)).toThrow(/renewable/);
});
