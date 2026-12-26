import { writeFileSync } from 'node:fs';
import { overnightTranscript } from '../src/bench/fixtures.ts';

const path = new URL('../fixtures/overnight-3d-session.jsonl', import.meta.url);
writeFileSync(path, `${overnightTranscript().map((l) => JSON.stringify(l)).join('\n')}\n`);
console.log(`wrote ${path.pathname}`);
