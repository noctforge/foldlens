import { isErrorLine, isWarningLine, template } from '../core/text.ts';
import { clip, Collapser, FRAME, sample, share, VENDOR_FRAME } from './shared.ts';
import type { FoldBody, Folder, FoldInput } from './types.ts';

const PROGRESS =
  /\b\d{1,3}(?:\.\d+)?\s?%|^\s*Fra:\s*\d+|\bSample \d+\/\d+|^\s*\[\s*\d+\s*[/%]\s*\d*\]|\b(?:frame|step|tile|chunk|module)s?[ :=#]*\d+\s*(?:\/|of)\s*\d+|^\s*(?:Compiling|Downloading|Downloaded|Fetching|Unpacking|Resolving|Collecting|Installing|Preparing|Receiving|Extracting|Pulling|Transforming|Bundling)\b|[█▓▒░━╸#=]{6,}|^Saved: |^\s*Time: \d|^\s*[|/\\-]\s*$/i;
const BUILD_COMMAND =
  /\b(?:tsc|webpack|vite|rollup|esbuild|next build|turbo|eslint|biome|prettier|ruff|mypy|flake8|gcc|g\+\+|clang|make|cmake|ninja|bazel|gradle|mvn|cargo (?:build|check|clippy|run)|go (?:build|vet)|dotnet|docker build|pip install|apt(?:-get)?|npm (?:ci|i|install|run)|pnpm|yarn|blender|ffmpeg|gltf|three|puppeteer|playwright)\b/i;
const RENDER = /^(?:Fra:\d+|Blender \d|Read blend:|Saved: ')|THREE\.|WebGL|GL_INVALID|GLTFLoader|EEVEE|\bCycles\b|\bOptiX\b|\bCUDA\b/;

/** Lines that belong to the error above them: frames, carets, notes, source excerpts. */
const CONTEXT = /^\s{2,}\S|^\s*(?:\^|~|\||-->|=)|^\s*\d+ \|/;

export const buildLog: Folder = {
  name: 'build-log',
  detect({ lines, command }: FoldInput): boolean {
    const s = sample(lines, 240);
    if (share(s, PROGRESS) > 0.2 || share(s, RENDER) > 0.2) return true;
    if (s.filter((l) => FRAME.test(l)).length >= 8) return true;
    return BUILD_COMMAND.test(command ?? '') && lines.length > 30;
  },

  fold({ lines }: FoldInput): FoldBody | null {
    const out = new Collapser('progress or repeated lines');
    const seen = new Map<string, number>();
    const errorSeen = new Map<string, number>();
    const warnings = new Map<string, number>();
    let errors = 0;
    let vendor = 0;
    let contextLeft = 0;
    let lastProgress = '';
    const moreErrors: string[] = [];

    for (const line of lines) {
      if (line.trim() === '') {
        out.drop(line);
        continue;
      }
      if (FRAME.test(line) && VENDOR_FRAME.test(line)) {
        vendor++;
        continue;
      }
      const key = template(line);
      if (isErrorLine(line)) {
        errors++;
        const n = (errorSeen.get(line.trim()) ?? 0) + 1;
        const sameShape = (errorSeen.get(key) ?? 0) + 1;
        errorSeen.set(line.trim(), n);
        if (key !== line.trim()) errorSeen.set(key, sameShape);
        // Identical errors twice, similar errors up to twelve times: the count is reported below.
        if (n <= 2 && sameShape <= 12) {
          out.keep(clip(line, 1000));
          contextLeft = 6;
        } else {
          // Same message, other place: every location matters to whoever has to fix it.
          const where = /^\s*((?:[A-Za-z]:)?[^\s:(]{1,200}[:(]\d+(?:[:,]\d+)?\)?)/.exec(line)?.[1];
          if (where && n === 1) moreErrors.push(where);
          out.drop(line);
        }
        continue;
      }
      if (isWarningLine(line)) {
        const n = (warnings.get(key) ?? 0) + 1;
        warnings.set(key, n);
        if (n <= 2) out.keep(line);
        else out.drop(line);
        contextLeft = 0;
        continue;
      }
      if (contextLeft > 0 && CONTEXT.test(line)) {
        contextLeft--;
        out.keep(line);
        continue;
      }
      contextLeft = 0;
      const progress = PROGRESS.test(line);
      if (progress) lastProgress = line;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > (progress ? 1 : 2)) out.drop(line);
      else out.keep(line);
    }

    const warned = [...warnings.values()].reduce((a, b) => a + b, 0);
    const summary = [
      `${errors} error lines, ${warned} warning lines (${warnings.size} distinct)${vendor ? `, ${vendor} vendor frames removed` : ''}`,
      lastProgress ? `last progress: ${clip(lastProgress.trim(), 160)}` : '',
    ].filter(Boolean);
    const also = moreErrors.length ? `\n${moreErrors.length} more errors like the ones above, at: ${moreErrors.slice(0, 80).join(' ')}${moreErrors.length > 80 ? ` (+${moreErrors.length - 80})` : ''}` : '';
    return { body: `${summary.join('\n')}\n${out.finish()}${also}`, signals: errors + warned };
  },
};
