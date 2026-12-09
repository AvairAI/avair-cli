import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountRow, parseAccountLine } from '../../src/commands/tools.js';

// Enrich Accounts fixes plan 2026-12-04 S2 (V3b): the CLI reads a line as the
// web page and the server do; the cases are shared.
const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../../backend/tests/fixtures/account_list_lines.json'), 'utf8')) as {
  cases: { line: string; page: Record<string, string> | null }[];
};

describe('--account line', () => {
  it.each(fixture.cases.map(c => [c.line, c.page] as const))('reads %j', (line, expected) => {
    expect(parseAccountLine(line)).toEqual(expected);
  });

  it('refuses a line with no company name', () => {
    expect(() => accountRow('   ')).toThrow('has no company name');
  });
});
