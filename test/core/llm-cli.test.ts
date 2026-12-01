import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/core/config/load.js';
import type { LlmRequest } from '../../src/core/llm/types.js';
import type { CliRunOptions, CliRunResult, CliRunner } from '../../src/core/llm/providers/cli.js';
import { createCliProvider } from '../../src/core/llm/providers/cli.js';

interface RunnerCall {
  cmd: string;
  args: readonly string[];
  stdin: string;
  opts: CliRunOptions;
}

function fakeRunner(result: Partial<CliRunResult> = {}): { run: CliRunner; calls: RunnerCall[] } {
  const calls: RunnerCall[] = [];
  const run: CliRunner = async (cmd, args, stdin, opts) => {
    calls.push({ cmd, args, stdin, opts });
    return { code: result.code ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { run, calls };
}

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    purpose: 'assistant.turn',
    tier: 'standard',
    sensitivity: 'sensitive',
    messages: [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'again' },
    ],
    ...overrides,
  };
}

function claudeResult(text: string, inputTokens = 12, outputTokens = 7): string {
  return JSON.stringify({ result: text, usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
}

function agyResult(
  response: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    conversation_id: 'conv-123',
    status: 'SUCCESS',
    response,
    duration_seconds: 3.5,
    num_turns: 1,
    usage: {
      input_tokens: 9393,
      output_tokens: 26,
      thinking_tokens: 20,
      cache_read_tokens: 0,
      total_tokens: 9419,
    },
    ...overrides,
  });
}

const CLAUDE_ARGS = [
  '-p',
  '--output-format',
  'json',
  '--model',
  'sonnet',
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  'project',
  '--no-session-persistence',
];

const CODEX_FEATURES = [
  'shell_tool',
  'unified_exec',
  'code_mode_host',
  'apps',
  'plugins',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'image_generation',
  'multi_agent',
  'goals',
  'view_image',
  'hooks',
  'sleep_tool',
  'skill_search',
  'tool_suggest',
];

const CODEX_ARGS = [
  'exec',
  '--ephemeral',
  '--ignore-user-config',
  '--ignore-rules',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
  ...CODEX_FEATURES.flatMap((feature) => ['-c', `features.${feature}=false`]),
  '-c',
  'mcp_servers={}',
  '-c',
  'web_search="disabled"',
  '--model',
  'gpt-5-codex',
  '-',
];

describe('claude-cli provider', () => {
  it('runs the CLI with tools disabled and sends the prompt on stdin', async () => {
    const fake = fakeRunner({ stdout: claudeResult('안녕하세요') });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });

    const response = await provider.complete('sonnet', request());

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.cmd).toBe('claude');
    expect(call.args).toEqual(CLAUDE_ARGS);
    expect(call.args.some((arg) => arg.includes('Answer briefly.'))).toBe(false);
    expect(call.stdin).toContain('Answer briefly.');
    expect(call.stdin).toContain('User: hello');
    expect(call.stdin).toContain('Assistant: hi');
    expect(call.stdin).toContain('User: again');
    expect(call.opts.timeoutMs).toBe(120_000);
    expect(response).toEqual({
      text: '안녕하세요',
      providerId: 'claude',
      model: 'sonnet',
      usage: { inputTokens: 12, outputTokens: 7, costUsd: 0 },
    });
  });

  it('appends the JSON Schema instruction to the prompt', async () => {
    const fake = fakeRunner({ stdout: claudeResult('{"ok":true}') });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

    await provider.complete('sonnet', request({ jsonSchema: schema }));

    expect(fake.calls[0]?.stdin).toContain(
      `Respond with a single JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}`,
    );
  });

  it('honours a custom command, timeout and abort signal', async () => {
    const fake = fakeRunner({ stdout: claudeResult('ok') });
    const controller = new AbortController();
    const provider = createCliProvider({
      id: 'claude',
      kind: 'claude-cli',
      command: '/opt/homebrew/bin/claude',
      timeoutMs: 5_000,
      run: fake.run,
    });

    await provider.complete('haiku', request({ signal: controller.signal }));

    expect(fake.calls[0]?.cmd).toBe('/opt/homebrew/bin/claude');
    expect(fake.calls[0]?.opts.timeoutMs).toBe(5_000);
    expect(fake.calls[0]?.opts.signal?.aborted).toBe(false);

    // The runner sees the caller's abort through the combined signal.
    let passed: AbortSignal | undefined;
    const waiting = createCliProvider({
      id: 'claude',
      kind: 'claude-cli',
      run: async (_cmd, _args, _stdin, opts) => {
        passed = opts.signal;
        return await new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    const pending = waiting.complete('haiku', request({ signal: controller.signal }));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(passed?.aborted).toBe(true);
  });

  it('reports a non-zero exit with the first 200 characters of stderr and no prompt text', async () => {
    const stderr = 'failure detail '.repeat(40);
    const fake = fakeRunner({ code: 3, stderr });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });

    const error = await provider.complete('sonnet', request()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('exit code 3');
    expect(message).toContain(stderr.trim().slice(0, 200));
    expect(message).not.toContain(stderr.trim().slice(0, 201));
    expect(message).not.toContain('hello');
  });

  it('asks the owner to log in when the CLI reports an auth failure', async () => {
    const fake = fakeRunner({ code: 1, stderr: 'Invalid API key · Please run /login' });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });

    await expect(provider.complete('sonnet', request())).rejects.toThrow(/not logged in.*`claude`/s);
  });

  it('rejects an empty answer', async () => {
    const fake = fakeRunner({ stdout: claudeResult(''), stderr: 'nothing came back' });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });

    await expect(provider.complete('sonnet', request())).rejects.toThrow(
      /empty answer: nothing came back/,
    );
  });

  it('rejects malformed JSON output', async () => {
    const fake = fakeRunner({ stdout: 'not json', stderr: 'parse trouble' });
    const provider = createCliProvider({ id: 'claude', kind: 'claude-cli', run: fake.run });

    await expect(provider.complete('sonnet', request())).rejects.toThrow(/invalid JSON: parse trouble/);
  });
});

describe('codex-cli provider', () => {
  it('runs codex exec in a read-only sandbox with user config and tools disabled', async () => {
    const fake = fakeRunner({ stdout: '  the answer \n' });
    const provider = createCliProvider({ id: 'codex', kind: 'codex-cli', run: fake.run });

    const response = await provider.complete('gpt-5-codex', request());

    const call = fake.calls[0]!;
    expect(call.cmd).toBe('codex');
    expect(call.args).toEqual(CODEX_ARGS);
    expect(call.args).not.toContain('--search');
    expect(call.stdin).toContain('User: hello');
    expect(response.text).toBe('the answer');
    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it('suggests the login command on an auth failure', async () => {
    const fake = fakeRunner({ code: 1, stderr: 'Not authenticated. Run codex login.' });
    const provider = createCliProvider({ id: 'codex', kind: 'codex-cli', run: fake.run });

    await expect(provider.complete('gpt-5-codex', request())).rejects.toThrow(/not logged in.*codex login/s);
  });

  it('rejects an empty answer', async () => {
    const fake = fakeRunner({ stdout: '   \n', stderr: 'silence' });
    const provider = createCliProvider({ id: 'codex', kind: 'codex-cli', run: fake.run });

    await expect(provider.complete('gpt-5-codex', request())).rejects.toThrow(/empty answer: silence/);
  });
});

describe('agy-cli provider', () => {
  it('runs agy in headless print plan mode with closed stdin and parses JSON output', async () => {
    const fake = fakeRunner({ stdout: agyResult('안녕하세요') });
    const provider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: fake.run });

    const response = await provider.complete('gemini-4-neon-medium', request());

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.cmd).toBe('agy');
    expect(call.stdin).toBe('');
    expect(call.args[0]).toBe('--print');
    expect(call.args[1]).toContain('Answer briefly.');
    expect(call.args[1]).toContain('User: hello');
    expect(call.args[1]).toContain('Assistant: hi');
    expect(call.args[1]).toContain('User: again');
    expect(call.args.slice(2)).toEqual(['--output-format', 'json', '--mode', 'plan', '--model', 'gemini-4-neon-medium']);
    expect(call.opts.timeoutMs).toBe(120_000);
    expect(response).toEqual({
      text: '안녕하세요',
      providerId: 'agy',
      model: 'gemini-4-neon-medium',
      usage: { inputTokens: 9393, outputTokens: 26, costUsd: 0 },
    });
  });

  it('appends the JSON Schema instruction to the prompt argument', async () => {
    const fake = fakeRunner({ stdout: agyResult('{"ok":true}') });
    const provider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: fake.run });
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

    await provider.complete('gemini-4-neon-high', request({ jsonSchema: schema }));

    expect(fake.calls[0]?.stdin).toBe('');
    expect(fake.calls[0]?.args[1]).toContain(
      `Respond with a single JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}`,
    );
  });

  it('honours a custom command path, timeout, and missing usage fields', async () => {
    const fake = fakeRunner({ stdout: JSON.stringify({ status: 'SUCCESS', response: 'ok' }) });
    const provider = createCliProvider({
      id: 'agy',
      kind: 'agy-cli',
      command: '/opt/homebrew/bin/agy',
      timeoutMs: 8_000,
      run: fake.run,
    });

    const response = await provider.complete('gemini-4-neon-low', request());

    expect(fake.calls[0]?.cmd).toBe('/opt/homebrew/bin/agy');
    expect(fake.calls[0]?.opts.timeoutMs).toBe(8_000);
    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it('reports non-SUCCESS JSON status with clear error detail', async () => {
    const fake = fakeRunner({
      stdout: agyResult('', { status: 'ERROR', error: 'model unavailable' }),
    });
    const provider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: fake.run });

    await expect(provider.complete('gemini-4-neon-medium', request())).rejects.toThrow(
      /Antigravity CLI failed with status ERROR: model unavailable/,
    );
  });

  it('falls back to stderr when non-SUCCESS JSON status has no error field', async () => {
    const fake = fakeRunner({
      stdout: agyResult('', { status: 'FAILED' }),
      stderr: 'upstream timeout',
    });
    const provider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: fake.run });

    await expect(provider.complete('gemini-4-neon-medium', request())).rejects.toThrow(
      /Antigravity CLI failed with status FAILED: upstream timeout/,
    );
  });

  it('reports a non-zero exit with truncated stderr and suggests agy login on sign-in failure', async () => {
    const stderr = 'failure detail '.repeat(40);
    const failedFake = fakeRunner({ code: 2, stderr });
    const failedProvider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: failedFake.run });

    const error = await failedProvider.complete('gemini-4-neon-medium', request()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Antigravity CLI failed with exit code 2');
    expect(message).toContain(stderr.trim().slice(0, 200));
    expect(message).not.toContain(stderr.trim().slice(0, 201));

    const authFake = fakeRunner({
      code: 1,
      stderr: 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',
    });
    const authProvider = createCliProvider({ id: 'agy', kind: 'agy-cli', run: authFake.run });
    await expect(authProvider.complete('gemini-4-neon-medium', request())).rejects.toThrow(
      /Antigravity CLI is not logged in.*`agy`/s,
    );
  });

  it('rejects malformed JSON, unexpected payloads, and empty answers', async () => {
    const badJson = createCliProvider({
      id: 'agy',
      kind: 'agy-cli',
      run: fakeRunner({ stdout: 'not json', stderr: 'bad output' }).run,
    });
    await expect(badJson.complete('gemini-4-neon-medium', request())).rejects.toThrow(/invalid JSON: bad output/);

    const missingStatus = createCliProvider({
      id: 'agy',
      kind: 'agy-cli',
      run: fakeRunner({ stdout: JSON.stringify({ response: 'ok' }), stderr: 'no status' }).run,
    });
    await expect(missingStatus.complete('gemini-4-neon-medium', request())).rejects.toThrow(
      /unexpected response: no status/,
    );

    const emptyAnswer = createCliProvider({
      id: 'agy',
      kind: 'agy-cli',
      run: fakeRunner({ stdout: agyResult('   '), stderr: 'blank' }).run,
    });
    await expect(emptyAnswer.complete('gemini-4-neon-medium', request())).rejects.toThrow(/empty answer: blank/);
  });
});

describe('CLI provider config', () => {
  it('accepts all CLI kinds and an optional command', () => {
    const config = parseConfig({
      version: 1,
      assistant: { name: '비서', language: 'ko', timezone: 'Asia/Seoul' },
      owner: { discordUserId: '12345678901234567' },
      llm: {
        providers: [
          { id: 'claude-cli', kind: 'claude-cli' },
          { id: 'codex-cli', kind: 'codex-cli', command: '/opt/homebrew/bin/codex' },
          { id: 'agy-cli', kind: 'agy-cli', command: '/Users/example/.local/bin/agy' },
        ],
        routes: [
          { providerId: 'claude-cli', model: 'sonnet', tiers: ['standard'], maxSensitivity: 'sensitive' },
          { providerId: 'codex-cli', model: 'gpt-5-codex', tiers: ['fast'], maxSensitivity: 'sensitive' },
          { providerId: 'agy-cli', model: 'gemini-4-neon-high', tiers: ['deep'], maxSensitivity: 'sensitive' },
        ],
      },
    });

    expect(config.llm.providers.map((provider) => provider.kind)).toEqual(['claude-cli', 'codex-cli', 'agy-cli']);
    expect(config.llm.providers[1]?.command).toBe('/opt/homebrew/bin/codex');
    expect(config.llm.providers[2]?.command).toBe('/Users/example/.local/bin/agy');
    expect(config.llm.providers[0]?.priceIn).toBe(0);
    expect(config.llm.providers[2]?.priceIn).toBe(0);
  });
});
