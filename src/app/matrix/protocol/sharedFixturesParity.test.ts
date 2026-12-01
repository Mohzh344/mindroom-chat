import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const mindroomCheckout = process.env.E2E_MINDROOM_CHECKOUT;
const chatUiContractFixture = process.env.CHAT_UI_CONTRACT_FIXTURE;
const chatUiFixturePath = 'src/app/ui-actions/__fixtures__/chatUiBackendContract.json';

const sharedFixtures = [
  [
    'tests/live_frames/fixtures/live-frames-v1.json',
    'src/app/messages/live/__fixtures__/live-frames-v1.json',
  ],
  [
    'tests/live_frames/fixtures/subagent-frames-v1.json',
    'src/app/messages/live/__fixtures__/subagent-frames-v1.json',
  ],
  [
    'tests/live_frames/fixtures/live-markdown-parity-v1.json',
    'src/app/messages/live/__fixtures__/live-markdown-parity-v1.json',
  ],
  [
    'tests/fixtures/tool-positions-v1.json',
    'src/app/matrix/protocol/__fixtures__/tool-positions-v1.json',
  ],
  [
    'tests/fixtures/provider_usage_contract.json',
    'src/app/usage/__fixtures__/providerUsageContract.json',
  ],
  [
    'tests/fixtures/thread-workflow-cases.json',
    'src/app/event-store/threads/fixtures/thread-workflow-cases.json',
  ],
] as const;

const readChatFixture = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

describe.skipIf(!mindroomCheckout)('shared backend fixture parity', () => {
  it.each(sharedFixtures)('matches MindRoom %s', (backendPath, chatPath) => {
    if (!mindroomCheckout) throw new Error('E2E_MINDROOM_CHECKOUT is required');
    const source = join(mindroomCheckout, backendPath);
    expect(readChatFixture(chatPath), `Fixture drift: copy ${source} to ${chatPath}`).toBe(
      readFileSync(source, 'utf8')
    );
  });

  it.skipIf(!chatUiContractFixture)('matches the generated Chat UI contract', () => {
    if (!chatUiContractFixture) throw new Error('CHAT_UI_CONTRACT_FIXTURE is required');
    expect(
      readChatFixture(chatUiFixturePath),
      `Fixture drift: run \`uv run --frozen --no-dev python -m tests.chat_ui_contract_fixture --output <path>\` from the MindRoom checkout, then copy the output to ${chatUiFixturePath}`
    ).toBe(readFileSync(chatUiContractFixture, 'utf8'));
  });
});
