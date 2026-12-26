import { truncate } from '../core/text.ts';

export const MAX_LINE = 400;
export const clip = (line: string, max = MAX_LINE): string => (line.length <= max ? line : `${line.slice(0, max)}… [+${line.length - max} chars]`);

/** A spread of lines from the start, middle and end, for cheap format detection. */
export function sample(lines: string[], n = 120): string[] {
  const full = lines.filter((l) => l.trim() !== '');
  if (full.length <= n) return full;
  const third = Math.floor(n / 3);
  const mid = Math.floor(full.length / 2);
  return [...full.slice(0, third), ...full.slice(mid, mid + third), ...full.slice(-third)];
}

export const share = (lines: string[], re: RegExp): number => (lines.length === 0 ? 0 : lines.filter((l) => re.test(l)).length / lines.length);

export const VENDOR_FRAME =
  /(?:node_modules[\\/]|node:internal|internal[\\/](?:modules|process|timers)|site-packages[\\/]|dist-packages[\\/]|\/usr\/lib\/|\/lib\/python\d|[\\/]Python\d+[\\/]Lib[\\/]|<frozen |\.cargo[\\/]registry|[\\/]rustc[\\/]|[\\/]go[\\/]pkg[\\/]mod[\\/]|\/usr\/local\/go\/|[\\/]Program Files[\\/]Go[\\/]|(?:java|jdk|sun|org\.junit|org\.gradle)\.[\w.$]+\()/;
export const FRAME = /^\s*(?:at\s+\S|File "[^"]+", line \d+|\d+:\s+0x|\S+\.\w+:\d+:in\s)/;

export const inlineList = (names: string[], max: number): string => {
  const shown = names.slice(0, max).map((n) => truncate(n, 48)).join(', ');
  return names.length > max ? `${shown}, +${names.length - max} more` : shown;
};

/** Emits kept lines and replaces each dropped run with one marker. */
export class Collapser {
  private out: string[] = [];
  private run: string[] = [];
  private readonly label: string;
  private readonly minRun: number;
  dropped = 0;

  constructor(label: string, minRun = 3) {
    this.label = label;
    this.minRun = minRun;
  }

  keep(line: string): void {
    this.flush();
    if (line.trim() === '' && (this.out.at(-1) ?? '').trim() === '') return;
    this.out.push(clip(line));
  }

  drop(line: string): void {
    this.run.push(line);
  }

  private flush(): void {
    const real = this.run.filter((l) => l.trim() !== '');
    if (real.length > 0 && real.length < this.minRun) this.out.push(...real.map((l) => clip(l)));
    else if (real.length > 0) {
      this.dropped += real.length;
      this.out.push(`⋯ ${real.length} ${this.label}`);
    }
    this.run = [];
  }

  finish(): string {
    this.flush();
    return this.out.join('\n').trim();
  }
}
