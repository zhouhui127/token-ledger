import * as workbuddy from './workbuddy.mjs';
import * as kimiCode from './kimi-code.mjs';
import * as zcode from './zcode.mjs';
import * as minimaxCode from './minimax-code.mjs';
import * as claudeCode from './claude-code.mjs';
import * as codexCli from './codex-cli.mjs';
import * as openclaw from './openclaw.mjs';
import * as deepseekHarness from './deepseek-harness.mjs';

export const ADAPTERS = [workbuddy, kimiCode, zcode, minimaxCode, claudeCode, codexCli, openclaw, deepseekHarness];

export function pickAdapters(only) {
  if (!only) return ADAPTERS;
  const wanted = new Set(
    only
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return ADAPTERS.filter((a) => wanted.has(a.id));
}