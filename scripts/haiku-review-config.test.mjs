import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const review = readFileSync(new URL('../.github/workflows/claude-code-review.yml', import.meta.url), 'utf8');
const adversarial = readFileSync(new URL('../.github/workflows/adversarial-review.yml', import.meta.url), 'utf8');

function inlineCommentHookCommand(workflow) {
  const lines = workflow.split('\n');
  const index = lines.findIndex((line) => line.trim() === 'settings: |');
  if (index < 0) throw new Error('Missing inline-review hook settings');

  const jsonLines = [];
  for (const line of lines.slice(index + 1)) {
    if (!line.startsWith('            ')) break;
    jsonLines.push(line.slice(12));
  }
  const settings = JSON.parse(jsonLines.join('\n'));
  const hook = settings.hooks?.PreToolUse?.[0];
  if (hook?.matcher !== 'mcp__github_inline_comment__create_inline_comment' ||
      hook.hooks?.[0]?.type !== 'command') {
    throw new Error('Expected the inline-comment PreToolUse guard');
  }
  return hook.hooks[0].command;
}

describe('Haiku-only CI review configuration', () => {
  it('uses Haiku for every model and forces it for delegated review agents', () => {
    expect(review).toContain('--model haiku');
    expect(adversarial).toContain('adversarial-review --provider claude --model claude-haiku-5-5');
    expect(adversarial).toContain('CLAUDE_CODE_EFFORT_LEVEL: medium');
    for (const workflow of [review, adversarial]) {
      expect(workflow).toContain('CLAUDE_CODE_SUBAGENT_MODEL: haiku');
      expect(workflow).toContain("CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1'");
      expect(workflow).not.toMatch(/--model (?:sonnet|opus|claude-sonnet|claude-opus)/u);
    }
    expect(review).toContain("classify_inline_comments: 'false'");
    expect(review).toContain('"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"');
    expect(review).toContain('"CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"');
  });

  const hook = (input) => {
    const result = spawnSync('sh', ['-c', inlineCommentHookCommand(review)], { input, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    return result.status;
  };
  const othersArb = fc.dictionary(fc.constantFrom('path', 'body', 'line', 'side'), fc.oneof(fc.string(), fc.integer(), fc.boolean()));
  const notTrue = fc.anything({ maxDepth: 1 }).filter((value) => value !== true);

  it.each([
    ['confirmed', fc.constant({ confirmed: true }), 0],
    ['missing', fc.constant({}), 2],
    ['false', fc.constant({ confirmed: false }), 2],
    ['string', fc.string().map((confirmed) => ({ confirmed: confirmed || 'true' })), 2],
    ['null', notTrue.map((value) => ({ confirmed: value ?? null })), 2]
  ])('%s confirmation gives the expected hook exit status', (_name, confirmationArb, expected) => {
    fc.assert(
      fc.property(confirmationArb, othersArb, (confirmation, others) => {
        expect(hook(JSON.stringify({ tool_input: { ...others, ...confirmation }, ...others }))).toBe(expected);
      })
    );
  }, 300_000);

  it('rejects malformed hook input', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string().map((text) => `{${text}`), othersArb.map((others) => JSON.stringify({ tool_input: { ...others, confirmed: true } }).slice(0, -1))), (input) => {
        expect(hook(input)).toBe(2);
      })
    );
  }, 300_000);
});
