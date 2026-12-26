import { isErrorLine } from '../core/text.ts';
import { clip, Collapser, FRAME, sample, VENDOR_FRAME } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

/** Only lines that positively say "this passed" are dropped. Anything unrecognised is kept. */
const PASS_LINE = new RegExp(
  [
    String.raw`^\S+::.*\s(?:PASSED|SKIPPED|XFAIL|XPASS)(?:\s.*)?$`, // pytest -v
    String.raw`^(?:PASSED|SKIPPED)\s`, // pytest -rA
    String.raw`^\S+\.py\s[.sxX]+(?:\s+\[\s*\d+%\])?$`, // pytest
    String.raw`^[.sxX]{5,}(?:\s+\[\s*\d+%\])?$`,
    String.raw`^\s*(?:✓|✔|√)\s`, // jest, vitest, mocha
    String.raw`^\s*(?:↓|○)\s`,
    String.raw`^\s*PASS\s+\S+`,
    String.raw`^\s*ok \d+\b(?!.*# TODO)`, // TAP
    String.raw`^\s*=== (?:RUN|PAUSE|CONT|NAME)\s`, // go
    String.raw`^\s*--- (?:PASS|SKIP):`,
    String.raw`^ok\s+\S+\s+(?:\(cached\)|[\d.]+s)`,
    String.raw`^\?\s+\S+\s+\[no test files\]`,
    String.raw`^PASS$`,
    String.raw`^test .* \.\.\. (?:ok|ignored)$`, // cargo
    String.raw`^\s*(?:Compiling|Downloading|Downloaded|Fresh|Checking) \S+ v\d`,
    String.raw`^\s+duration_ms:? [\d.]+$`,
  ].join('|'),
  'u',
);
const FAIL_LINE = /\bFAILED\b|^\s*FAIL\s|^\s*(?:✗|✘|×|✕)\s|^not ok |--- FAIL:|\.\.\. FAILED$|^\s*\d+\) /;
const SUMMARY =
  /^=+ .*\b(?:passed|failed|error)\b.* =+$|^\s*Tests?:?\s+.*\b(?:passed|failed|total)\b|^\s*Test (?:Suites|Files):?\s|^\s*\d+ (?:passing|failing|pending)\b|\b\d+ examples?, \d+ failures?|^test result: |^# (?:tests|pass|fail) \d+|^(?:FAIL|ok)\s+\S+\s+[\d.]+s$/;

const indentOf = (l: string): number => l.length - l.trimStart().length;

export const testRunner: Folder = {
  name: 'test-runner',
  detect({ lines, command }: FoldInput): boolean {
    const s = sample(lines, 240);
    const passes = s.filter((l) => PASS_LINE.test(l)).length;
    const hasSummary = lines.slice(-60).some((l) => SUMMARY.test(l));
    const named = /\b(?:pytest|jest|vitest|mocha|rspec|go test|cargo (?:test|nextest)|node --test|(?:npm|pnpm|yarn|bun)(?: run)? test)\b/.test(command ?? '');
    return (hasSummary && passes >= 1) || passes >= 8 || (named && (hasSummary || passes >= 3));
  },

  fold({ lines }: FoldInput): FoldBody | null {
    const drop = lines.map((l) => PASS_LINE.test(l) && !FAIL_LINE.test(l));
    // "describe" titles whose tests all passed are noise too: walk up from each dropped line.
    for (let i = lines.length - 2; i >= 0; i--) {
      const line = lines[i]!;
      if (drop[i] || line.trim() === '' || !drop[i + 1]) continue;
      const title = line.length < 160 && !isErrorLine(line) && !FAIL_LINE.test(line) && !SUMMARY.test(line);
      if (title && /^\s*[\p{L}\d#.<`'"(]/u.test(line) && indentOf(line) < indentOf(lines[i + 1]!) && !/[:{(,]$/.test(line)) drop[i] = true;
    }
    const failing = lines.filter((l) => FAIL_LINE.test(l)).length;
    const passed = drop.filter(Boolean).length;
    if (passed === 0) return null;

    const out = new Collapser('passing-test lines');
    let vendor = 0;
    lines.forEach((line, i) => {
      if (drop[i]) return out.drop(line);
      if (FRAME.test(line) && VENDOR_FRAME.test(line)) {
        vendor++;
        return;
      }
      out.keep(clip(line, 1000));
    });
    const tail = vendor > 0 ? `\n⋯ ${vendor} vendor stack frames removed` : '';
    return { body: out.finish() + tail, signals: failing };
  },
};
