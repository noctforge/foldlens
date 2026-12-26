/**
 * Secrets are removed before anything reaches disk. All quantifiers are bounded so that hostile
 * input cannot cause super-linear matching.
 */
type Rule = [kind: string, probe: RegExp, re: RegExp, replacement: string | ((...m: string[]) => string)];

const mark = (kind: string): string => `[REDACTED:${kind}]`;
const SECRET_NAME = '(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|APIKEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY|CREDENTIALS?|DATABASE_URL|DSN)';

const PEM = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----[\s\S]{0,20000}?(?:-----END \1-----|$(?![\s\S]))/g;

const RULES: Rule[] = [
  ['pem', /-----BEGIN /, PEM, mark('pem')],
  ['anthropic', /sk-ant-/, /\bsk-ant-[A-Za-z0-9_-]{10,300}/g, mark('anthropic-key')],
  ['openai', /\bsk-/, /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,300}/g, mark('api-key')],
  ['stripe', /_(?:live|test)_/, /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{10,200}/g, mark('stripe-key')],
  ['github', /gh[pousr]_|github_pat_/, /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})/g, mark('github-token')],
  ['gitlab', /glpat-/, /\bglpat-[A-Za-z0-9_-]{16,200}/g, mark('gitlab-token')],
  ['npm', /npm_/, /\bnpm_[A-Za-z0-9]{30,100}/g, mark('npm-token')],
  ['slack', /xox[abeprs]-/, /\bxox[abeprs]-[A-Za-z0-9-]{10,300}/g, mark('slack-token')],
  ['google', /AIza/, /\bAIza[A-Za-z0-9_-]{30,60}/g, mark('google-key')],
  ['aws', /A(?:KIA|SIA)/, /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, mark('aws-key-id')],
  ['jwt', /eyJ/, /\beyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{8,2000}/g, mark('jwt')],
  ['auth', /auth|bearer|basic/i, /\b(Bearer|Basic)(\s{1,4})[A-Za-z0-9._~+/=-]{12,8000}/gi, (_m, scheme, gap) => `${scheme}${gap}${mark('credential')}`],
  ['url', /:\/\//, /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,200}):[^\s/@]{1,500}@/gi, (_m, head) => `${head}:${mark('password')}@`],
  [
    'env',
    /(?:SECRET|TOKEN|PASS|KEY|CREDENTIAL|DATABASE_URL|DSN)/,
    new RegExp(`(^|[\\s;'"\`])((?:export |set )?[A-Z0-9_]{0,60}${SECRET_NAME}[A-Z0-9_]{0,40})(\\s{0,3}=\\s{0,3})("[^"\\n]{1,4000}"|'[^'\\n]{1,4000}'|[^\\s"'\`]{4,4000})`, 'gm'),
    (m, pre, name, eq, value) => (value!.includes('[REDACTED:') ? m! : `${pre}${name}${eq}${mark('env')}`),
  ],
  [
    'field',
    /secret|token|passw|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|credential/i,
    /(["']?\b[\w-]{0,40}(?:secret|password|passwd|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|(?:access|refresh|auth|id|session|bearer)[_-]?token|client[_-]?secret)["']?\s{0,3}[:=]\s{0,3})(["'])((?:(?!\2)[^\n\\]|\\.){6,4000})\2/gi,
    (m, head, quote, value) => (value!.includes('[REDACTED:') ? m! : `${head}${quote}${mark('field')}${quote}`),
  ],
  [
    'yaml',
    /(?:password|secret|token|api_?key)\s*:/i,
    /^(\s{0,40}[\w-]{0,40}(?:password|passwd|secret|api[_-]?key|(?:access|refresh|auth)[_-]?token)\s{0,3}:\s{1,3})(?!["'[{|>]|(?:true|false|null|undefined|string|number)\b)(\S{8,4000})$/gim,
    (_m, head) => `${head}${mark('field')}`,
  ],
];

export function redact(text: string): string {
  let out = text;
  for (const [, probe, re, replacement] of RULES) {
    if (!probe.test(out)) continue;
    out = out.replace(re, replacement as string);
  }
  return out;
}

/** Same, but line numbers stay true: only a PEM block spans lines, and it leaves empty ones behind. */
export const redactKeepingLines = (text: string): string => redact(text.replace(PEM, (m) => mark('pem') + '\n'.repeat(m.split('\n').length - 1)));
