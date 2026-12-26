export type FolderName = 'geometry-asset' | 'json' | 'git-diff' | 'test-runner' | 'server-log' | 'build-log' | 'generic';

export interface FoldInput {
  /** Terminal-cleaned, redacted text. */
  text: string;
  lines: string[];
  command?: string | undefined;
  filePath?: string | undefined;
}

export interface FoldBody {
  body: string;
  /** Error or anomaly lines the fold surfaced. */
  signals: number;
}

export interface Folder {
  name: FolderName;
  detect(input: FoldInput): boolean;
  fold(input: FoldInput): FoldBody | null;
}
