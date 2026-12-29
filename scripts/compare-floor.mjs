// Lower bound for the unchanged Blender benchmark's literal line-readability metric.
// This is not a compression algorithm: it deliberately ignores every separator,
// pointer, duplicate, and all protocol overhead. It therefore overestimates savings.
import { readFileSync } from 'node:fs';

const { calls } = JSON.parse(readFileSync(new URL('../fixtures/blender-session.json', import.meta.url), 'utf8'));
const norm = (l) => l.replace(/\d+:\d\d[:.]\d+(?:\.\d+)?|\d+\.\d{6,}/g, '<t>').trim();
const bytes = (s) => Buffer.byteLength(s);
const base = calls.reduce((total, c) => total + bytes(c.structured ? JSON.stringify({ result: c.text }) : c.text), 0);
const distinct = new Set(calls.flatMap((c) => c.text.split('\n').map(norm).filter(Boolean)));
const floor = [...distinct].reduce((total, line) => total + bytes(line), 0);
console.log(`Baseline: ${base} B; ${distinct.size} distinct nonempty normalized lines`);
console.log(`Literal visibility floor (even without delimiters or pointers): ${floor} B`);
console.log(`Maximum possible savings under this metric: ${(100 * (1 - floor / base)).toFixed(2)}%`);
console.log(`99% target: at most ${Math.floor(base / 100)} B; not compatible with 100% literal line visibility on this fixture.`);
