import { describe, it, expect } from 'vitest';
import {
  redactText,
  deepRedact,
  learnedRedactionPatterns,
  learnSecretValues,
  literalPattern,
  parseCustomPatterns,
} from '../../src/core/redactor.js';

// --- Default patterns: positive cases ---

describe('redactText — default patterns', () => {
  it('redacts AWS access key', () => {
    const { text, hits } = redactText('key=AKIAIOSFODNN7EXAMPLE');
    expect(text).toBe('key=[REDACTED:aws-key]');
    expect(hits).toHaveLength(1);
    expect(hits[0].pattern).toBe('aws-key');
  });

  it('redacts AWS secret after context keyword', () => {
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const { text } = redactText(`aws_secret_access_key=${secret}`);
    expect(text).toContain('[REDACTED:aws-secret]');
    expect(text).not.toContain(secret);
  });

  it('redacts GitHub token (ghp_)', () => {
    const token = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijkl';
    const { text, hits } = redactText(`GITHUB_TOKEN=${token}`);
    expect(text).toContain('[REDACTED:github-token]');
    expect(hits[0].pattern).toBe('github-token');
  });

  it('redacts GitHub token (gho_, ghs_, ghu_, ghp_)', () => {
    for (const prefix of ['gho', 'ghs', 'ghu', 'ghp', 'ghr']) {
      const token = `${prefix}_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijkl`;
      const { text } = redactText(token);
      expect(text).toBe('[REDACTED:github-token]');
    }
  });

  it('redacts Anthropic API key', () => {
    const { text } = redactText('ANTHROPIC_API_KEY=sk-ant-api03-abcdef1234567890');
    expect(text).toContain('[REDACTED:anthropic-key]');
  });

  it('redacts OpenAI API key', () => {
    const key = 'sk-' + 'a'.repeat(48);
    const { text } = redactText(`OPENAI_KEY=${key}`);
    expect(text).toContain('[REDACTED:openai-key]');
  });

  it('redacts Bearer token', () => {
    const { text } = redactText(
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
    );
    expect(text).toContain('[REDACTED:bearer]');
  });

  it('redacts password assignment', () => {
    const { text } = redactText('password=mysecretpass123');
    expect(text).toContain('[REDACTED:password]');
    expect(text).not.toContain('mysecretpass123');
  });

  it('redacts password with colon separator', () => {
    const { text } = redactText('password: hunter2');
    expect(text).toContain('[REDACTED:password]');
    expect(text).not.toContain('hunter2');
  });

  it('redacts URL with embedded credentials', () => {
    const { text } = redactText('https://user:pass@example.com/api');
    expect(text).toContain('[REDACTED:credentials]');
    expect(text).not.toContain('user:pass');
  });

  it('does not match ordinary URLs followed by an @ elsewhere on the line', () => {
    const { text, hits } = redactText(
      'npm notice Changelog: https://github.com/foo/bar then email me@example.com',
    );
    expect(text).not.toContain('[REDACTED:credentials]');
    expect(hits.filter((h) => h.type === 'url-with-creds')).toHaveLength(0);
  });

  it('does not match URL with port number', () => {
    const { text, hits } = redactText('server running at http://localhost:3000/api@v1');
    expect(text).not.toContain('[REDACTED:credentials]');
    expect(hits.filter((h) => h.type === 'url-with-creds')).toHaveLength(0);
  });

  it('redacts the password in non-http connection strings, keeping scheme and user', () => {
    expect(redactText('postgres://admin:secretpw@db.internal:5432/app').text).toBe(
      'postgres://admin:[REDACTED:credentials]@db.internal:5432/app',
    );
    expect(redactText('redis://default:p4ss@cache:6379').text).toBe(
      'redis://default:[REDACTED:credentials]@cache:6379',
    );
    expect(redactText('ssh://git@github.com/org/repo.git').text).toBe(
      'ssh://git@github.com/org/repo.git',
    );
  });

  it('redacts creds when URL appears mid-sentence with trailing text', () => {
    const { text } = redactText('see https://bob:hunter2@example.com/ and carry on');
    expect(text).toContain('[REDACTED:credentials]');
    expect(text).not.toContain('bob:hunter2');
  });

  it('redacts private key block', () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn+ygWyF8PbnGPo
-----END RSA PRIVATE KEY-----`;
    const { text, hits } = redactText(`config:\n${pem}\nend`);
    expect(text).toContain('[REDACTED:private-key]');
    expect(text).not.toContain('MIIEow');
    expect(hits[0].pattern).toBe('private-key');
  });
});

// --- Default patterns: negative cases ---

describe('redactText — should NOT redact', () => {
  it('leaves normal text alone', () => {
    const input = 'This is a normal message about authentication.';
    const { text, hits } = redactText(input);
    expect(text).toBe(input);
    expect(hits).toHaveLength(0);
  });

  it('does not false-positive on short "sk-" strings', () => {
    // sk- followed by less than 32 chars should not match openai pattern
    const input = 'sk-short';
    const { text } = redactText(input);
    expect(text).toBe(input);
  });

  it('does not redact "password" without assignment', () => {
    const input = 'Please enter your password in the form';
    const { text } = redactText(input);
    expect(text).toBe(input);
  });

  it('does not redact AKIA prefix if too short', () => {
    const input = 'AKIA123'; // only 3 chars after AKIA, need 16
    const { text } = redactText(input);
    expect(text).toBe(input);
  });
});

// --- Deep redaction ---

describe('deepRedact', () => {
  it('redacts secrets in nested objects', () => {
    const input = {
      message: {
        content: [
          {
            type: 'text',
            text: 'My key is AKIAIOSFODNN7EXAMPLE',
          },
        ],
      },
      cwd: '/safe/path',
    };
    const { value, hits } = deepRedact(input);
    const result = value as typeof input;
    expect(result.message.content[0].text).toContain('[REDACTED:aws-key]');
    expect(result.cwd).toBe('/safe/path');
    expect(hits).toHaveLength(1);
  });

  it('does not mutate input', () => {
    const input = { key: 'AKIAIOSFODNN7EXAMPLE' };
    deepRedact(input);
    expect(input.key).toBe('AKIAIOSFODNN7EXAMPLE');
  });

  it('preserves non-string types', () => {
    const input = { count: 42, flag: true, empty: null };
    const { value } = deepRedact(input);
    expect(value).toEqual(input);
  });

  it('handles tool_use with secret in Bash command', () => {
    const input = {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Bash',
            input: {
              command:
                'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature" https://api.example.com',
            },
          },
        ],
      },
    };
    const { value, hits } = deepRedact(input);
    const result = value as typeof input;
    expect(result.message.content[0].input.command).toContain('[REDACTED:bearer]');
    expect(hits.length).toBeGreaterThanOrEqual(1);
  });
});

// --- Custom patterns ---

describe('parseCustomPatterns', () => {
  it('parses regex lines', () => {
    const content = 'INTERNAL_TOKEN_[A-Z0-9]+\nSECRET_\\d{6}';
    const patterns = parseCustomPatterns(content);
    expect(patterns).toHaveLength(2);
    expect(patterns[0].name).toBe('custom-1');
    expect(patterns[1].name).toBe('custom-2');
  });

  it('skips empty lines and comments', () => {
    const content = '# This is a comment\n\nACTUAL_PATTERN\n  \n# Another comment';
    const patterns = parseCustomPatterns(content);
    expect(patterns).toHaveLength(1);
    expect(patterns[0].regex.source).toBe('ACTUAL_PATTERN');
  });

  it('custom patterns work with redactText', () => {
    const patterns = parseCustomPatterns('CORP_KEY_[A-Z0-9]{8}');
    const { text } = redactText('token=CORP_KEY_ABCD1234', patterns);
    expect(text).toContain('[REDACTED:custom-1]');
  });
});

// --- Aggregated hit tracking ---

describe('redaction hits', () => {
  it('tracks context around matches', () => {
    const { hits } = redactText('before AKIAIOSFODNN7EXAMPLE after');
    expect(hits).toHaveLength(1);
    expect(hits[0].context).toContain('[***]');
    expect(hits[0].context).toContain('before');
    expect(hits[0].context).toContain('after');
  });

  it('tracks multiple hits from different patterns', () => {
    const text = 'key=AKIAIOSFODNN7EXAMPLE and password=secret123';
    const { hits } = redactText(text);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    const patterns = hits.map((h) => h.pattern);
    expect(patterns).toContain('aws-key');
    expect(patterns).toContain('password');
  });
});

describe('provider key formats added in 0.3.0', () => {
  const redacted = (text: string) => redactText(text).text;

  it('redacts OpenAI project, service-account and admin keys', () => {
    const body = 'aB3dE6gH9jK2mN5pQ8sT_uV1wX4yZ7-bC0dE3fG6hI9';
    expect(redacted(`OPENAI=sk-proj-${body}`)).toBe('OPENAI=[REDACTED:openai-key]');
    expect(redacted(`sk-svcacct-${body}`)).toBe('[REDACTED:openai-key]');
    expect(redacted(`sk-admin-${body}`)).toBe('[REDACTED:openai-key]');
  });

  it('still redacts legacy OpenAI keys and leaves short sk- strings alone', () => {
    expect(redacted('sk-' + 'a1B2c3D4'.repeat(5))).toBe('[REDACTED:openai-key]');
    expect(redacted('class sk-proj-card and sk-button')).toBe('class sk-proj-card and sk-button');
  });

  it('redacts GitHub fine-grained tokens', () => {
    const pat = 'github_pat_' + '11ABCDEFG0aBcDeFgHiJkL_' + 'mNoPqRsTuVwXyZ0123456789'.repeat(2);
    expect(redacted(`token is ${pat}.`)).toBe('token is [REDACTED:github-pat].');
  });

  it('redacts Google API keys', () => {
    const key = 'AIza' + 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY';
    expect(key).toHaveLength(39);
    expect(redacted(`key=${key}&q=1`)).toBe('key=[REDACTED:google-api-key]&q=1');
  });

  it('redacts Slack tokens', () => {
    expect(redacted('xoxb-1234567890-abcdefghij')).toBe('[REDACTED:slack-token]');
  });

  it('redacts generic secret assignments in several spellings', () => {
    expect(redacted('api_key = "f3a9c2e1b7d4a6f8c0e2"')).toBe('api_key = "[REDACTED:secret]"');
    expect(redacted('"client_secret": "Zx9Kq2Lm8Pw4Rt6Yv1Bn"')).toBe(
      '"client_secret": "[REDACTED:secret]"',
    );
    expect(redacted('WEBHOOK_TOKEN=9f8e7d6c5b4a39281706')).toBe('WEBHOOK_TOKEN=[REDACTED:secret]');
  });

  it('leaves identifiers and short values on the right-hand side alone', () => {
    const code = 'const token = parseAuthorizationHeader(req); secret: process.env.SECRET';
    expect(redacted(code)).toBe(code);
    expect(redacted('token: abc123')).toBe('token: abc123');
  });
});

describe('markers left by earlier patterns', () => {
  it('are not re-redacted by a greedy default pattern', () => {
    const env = literalPattern('env-value', 'maple-Orchid-63', '[REDACTED:env:DB_PASSWORD]', true);
    const { text, hits } = redactText('DB_PASSWORD=maple-Orchid-63 and password: hunter2', [env]);
    expect(text).toBe('DB_PASSWORD=[REDACTED:env:DB_PASSWORD] and password: [REDACTED:password]');
    expect(hits.map((h) => h.pattern)).toEqual(['env-value', 'password']);
  });

  it('inserts replacement text literally', () => {
    const odd = literalPattern('odd', 'needle', 'a$&b$1c', true);
    expect(redactText('x needle y', [odd]).text).toBe('x a$&b$1c y');
  });
});

describe('overlapping matches', () => {
  it('never leaves the tail of a key when a known value sits inside it', () => {
    // The env literal matches the middle of an Anthropic key.
    const env = literalPattern('env-value', 'abcd1234', '[REDACTED:env:DB_PASSWORD]', true);
    const { text, hits } = redactText('key sk-ant-zzabcd1234yyyyyyyy end', [env]);
    expect(text).toBe('key [REDACTED:anthropic-key] end');
    expect(hits.map((h) => h.pattern)).toEqual(['anthropic-key']);
  });

  it('covers the union when a default match sits inside a longer known value', () => {
    const env = literalPattern(
      'env-value',
      'XYZ-AKIAIOSFODNN7EXAMPLE-tail12345',
      '[REDACTED:env:COMPOSITE_KEY]',
      true,
    );
    expect(redactText('v=XYZ-AKIAIOSFODNN7EXAMPLE-tail12345.', [env]).text).toBe(
      'v=[REDACTED:env:COMPOSITE_KEY].',
    );
  });

  it('covers the union of partially overlapping matches', () => {
    const a = literalPattern('a', 'hello wor', '[A]', true);
    const b = literalPattern('b', 'lo world!!', '[B]', true);
    expect(redactText('say hello world!! now', [a, b]).text).toBe('say [B] now');
  });

  it('logs context from the finished text, so neighbours appear as markers', () => {
    const { hits } = redactText('a AKIAIOSFODNN7EXAMPLE b AKIAIOSFODNN7EXAMPLF c');
    expect(hits).toHaveLength(2);
    for (const hit of hits) expect(hit.context).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(hits[0].context).toBe('a [***] b [REDACTED:aws-key');
  });
});

describe('pattern fixes from the 0.3.0 audit', () => {
  const redacted = (text: string) => redactText(text).text;

  it('redacts Anthropic keys that contain underscores, whole', () => {
    expect(redacted('sk-ant-api03-AAAA_BBBB-cccc_dddd')).toBe('[REDACTED:anthropic-key]');
  });

  it('redacts SECRET_KEY-style assignments', () => {
    expect(redacted('SECRET_KEY=Zx9Kq2Lm8Pw4Rt6Yv1Bn')).toBe('SECRET_KEY=[REDACTED:secret]');
    expect(redacted('ACCESS_KEY_ID: Zx9Kq2Lm8Pw4Rt6Yv1Bn')).toBe(
      'ACCESS_KEY_ID: [REDACTED:secret]',
    );
    const model = 'tokenizer_name = "bert-base-uncased-v2-finetuned"';
    expect(redacted(model)).toBe(model);
  });

  it('redacts Slack webhook URLs and newer token prefixes', () => {
    // Assembled at runtime: written out whole, these synthetic values trip
    // GitHub's push protection.
    const webhook = ['https://hooks.slack.com/services', 'T00000000', 'B00000000', 'X'.repeat(24)];
    expect(redacted(webhook.join('/'))).toBe(
      'https://hooks.slack.com/services/[REDACTED:slack-webhook]',
    );
    expect(redacted(['xoxe', '1', 'abcdefghijklmnop'].join('-'))).toBe('[REDACTED:slack-token]');
  });

  it('stays fast on very long whitespace runs', () => {
    const started = Date.now();
    redactText('password' + ' '.repeat(60_000) + 'x');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('learnSecretValues', () => {
  const values = (text: string) => learnSecretValues(text).map((l) => `${l.pattern}:${l.value}`);

  it('learns values that labelled patterns find, without the quoting', () => {
    expect(values('password="Tr0ub4dor&3";')).toEqual(['password:Tr0ub4dor&3']);
    expect(values('API_KEY=z8Kq2Lm9Pw4Rt6Yv1Bn')).toEqual([
      'secret-assignment:z8Kq2Lm9Pw4Rt6Yv1Bn',
    ]);
    expect(values('postgres://app:s3cret-pw-9@db:5432/x')).toEqual(['url-password:s3cret-pw-9']);
    expect(values('Authorization: Bearer abcDEF123456ghiJKL7890mnop')).toEqual([
      'bearer:abcDEF123456ghiJKL7890mnop',
    ]);
  });

  it('does not learn values a shape pattern already catches everywhere', () => {
    expect(values('x-api-key: sk-ant-api03-Zx9Kq2Lm8Pw4')).toEqual([]);
    expect(values('token=ghp_' + 'a1B2c3D4e5F6g7H8i9J0'.repeat(2))).toEqual([]);
  });

  it('does not learn plain words, placeholders or variable references', () => {
    for (const text of [
      'password: required',
      'password=********',
      'password=${DB_PASSWORD}',
      'password: process.env.DB_PASSWORD',
      'password=<your-password>',
      'password=short1',
      'password=[REDACTED:password]',
      'password: /usr/local/bin/node',
      'password: string|null',
      'password=https://example.com/docs',
      'password: node_modules/.bin',
      'password: localhost:5432/db',
      'password: 12345678',
    ]) {
      expect(values(text), text).toEqual([]);
    }
  });
});

describe('learnedRedactionPatterns', () => {
  it('only matches the learned value as a whole token', () => {
    const patterns = learnedRedactionPatterns([{ pattern: 'password', value: 'hunter2-x9' }]);
    expect(redactText('a hunter2-x9 b hunter2-x9z c', patterns).text).toBe(
      'a [REDACTED:password] b hunter2-x9z c',
    );
  });

  it('still learns base64-like secrets that contain a slash', () => {
    expect(learnSecretValues('password: Ab3/Kq9+Zx72Lm/Pw4Rt').map((l) => l.value)).toEqual([
      'Ab3/Kq9+Zx72Lm/Pw4Rt',
    ]);
  });

  it('scrubs a learned value where it appears without its label', () => {
    const learned = learnSecretValues('API_KEY=z8Kq2Lm9Pw4Rt6Yv1Bn');
    const text = 'echo z8Kq2Lm9Pw4Rt6Yv1Bn | gh auth login --with-token';
    expect(redactText(text).text).toBe(text); // the label-based pattern alone misses it
    expect(redactText(text, learnedRedactionPatterns(learned)).text).toBe(
      'echo [REDACTED:secret-assignment] | gh auth login --with-token',
    );
  });

  it('dedupes values and replaces longer ones whole', () => {
    const patterns = learnedRedactionPatterns([
      { pattern: 'password', value: 'abc12345' },
      { pattern: 'password', value: 'abc12345-and-more' },
      { pattern: 'bearer', value: 'abc12345' },
    ]);
    expect(redactText('x abc12345-and-more y abc12345', patterns).text).toBe(
      'x [REDACTED:password] y [REDACTED:password]',
    );
  });
});

describe('password label in code (0.4.0)', () => {
  const kept = [
    'password: str -> str',
    'def login(kind: str, password: str | None) -> bool:',
    'password: Optional[str]',
    'DB_PASSWORD = os.environ.get("DB_PASSWORD", "")',
    'SITE_PASSWORD = os.getenv("SITE_PASSWORD") or None',
    'if password == other:',
    "password=''",
  ];
  for (const input of kept) {
    it(`leaves ${JSON.stringify(input)} alone`, () => {
      expect(redactText(input).text).toBe(input);
    });
  }

  it('does not take the next line when the value is empty', () => {
    expect(redactText('DB_PASSWORD=\nDB_PORT=5432').text).toBe('DB_PASSWORD=\nDB_PORT=5432');
  });

  it('still redacts real values, including ones that start like a type name', () => {
    expect(redactText('password: strong-Pass9').text).toBe('password: [REDACTED:password]');
    expect(redactText('password=None1x').text).toBe('password=[REDACTED:password]');
    expect(redactText('password: required').text).toBe('password: [REDACTED:password]');
  });

  it('does not learn code as a secret value', () => {
    expect(learnSecretValues('password = os.environ.get("PW")')).toEqual([]);
  });
});

describe('email addresses (0.4.0)', () => {
  it('redacts any address', () => {
    expect(redactText('write to neo.acar@itu.edu.tr or x+y@gmail.com.').text).toBe(
      'write to [REDACTED:email] or [REDACTED:email].',
    );
    expect(redactText('User-Agent: App/0.1 (someone@outlook.com)').text).toBe(
      'User-Agent: App/0.1 ([REDACTED:email])',
    );
  });

  const kept = [
    'git@github.com:NeoAcar/claude-handoff.git',
    'Co-Authored-By: Claude <noreply@anthropic.com>',
    'icon logo@2x.png',
    'npm i react@18.3.1 @types/node',
    'docs use user@example.com',
    'a@b',
    'pkg@latest',
  ];
  for (const input of kept) {
    it(`leaves ${JSON.stringify(input)} alone`, () => {
      expect(redactText(input).text).toBe(input);
    });
  }

  it('keeps the account-email label when both patterns match', () => {
    const account = literalPattern('account-email', 'neo@itu.edu.tr', '[REDACTED:account-email]');
    expect(redactText('from neo@itu.edu.tr', [account]).text).toBe('from [REDACTED:account-email]');
  });

  it('stays fast on a long run of address characters', () => {
    const started = Date.now();
    redactText('a'.repeat(200_000) + '@');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('public IPv4 addresses (0.4.0)', () => {
  it('redacts public addresses, with or without a port', () => {
    expect(redactText('visitor 46.106.14.22 and 176.88.122.9:443').text).toBe(
      'visitor [REDACTED:ip] and [REDACTED:ip]:443',
    );
  });

  const kept = [
    'local 192.168.1.10 127.0.0.1 10.0.0.5 172.20.0.1 169.254.1.1 100.64.0.1',
    'listen on 0.0.0.0:8000',
    'dns 1.1.1.1 1.0.0.1 8.8.8.8 8.8.4.4 9.9.9.9',
    'docs 192.0.2.4 198.51.100.7 203.0.113.9',
    'multicast 224.0.0.251',
    'Linux 6.6.87.2-microsoft-standard-WSL2',
    'Chrome 131.0.6778.85',
    'v1.2.3.4 and 1.2.3.4.5',
    'Claude Code 2.1.331',
    '999.1.1.1',
  ];
  for (const input of kept) {
    it(`leaves ${JSON.stringify(input)} alone`, () => {
      expect(redactText(input).text).toBe(input);
    });
  }
});

describe('email pattern inside URLs', () => {
  it('leaves URL user info to the credential patterns', () => {
    expect(redactText('https://bob@host.example.net/x').text).toBe(
      'https://bob@host.example.net/x',
    );
    expect(redactText('mailto:neo@gmail.com').text).toBe('mailto:[REDACTED:email]');
  });
});

describe('false alarms seen in a real 40k-record session (0.4.0)', () => {
  const kept = [
    '+@pytest.fixture(autouse=True)',
    '+@pytest.mark.parametrize("item", [',
    'y = x@self.weight',
    'Mozilla/5.0 (X11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'password = Config.OPS_PASSWORD',
    'password = settings.ops_password',
    'run deploy@v2.sh',
  ];
  for (const input of kept) {
    it(`leaves ${JSON.stringify(input)} alone`, () => {
      expect(redactText(input).text).toBe(input);
    });
  }

  it('still redacts addresses on country and generic domains', () => {
    expect(redactText('a.b@itu.edu.tr c@firma.com.tr d@x.io e@y.ai f@z.pl').text).toBe(
      '[REDACTED:email] [REDACTED:email] [REDACTED:email] [REDACTED:email] [REDACTED:email]',
    );
  });

  it('still redacts an IP after a URL scheme', () => {
    expect(redactText('http://46.106.14.22/admin').text).toBe('http://[REDACTED:ip]/admin');
  });
});

describe('0.4.0 audit: code skips must not hide real values', () => {
  const redacted = [
    'password=hunter2.prod',
    'password: abc.def1234',
    'password=correct.horse.battery.staple',
    'PASSWORD=Foo.Bar,rest',
    'password=(Zx9!kqLm2)',
    'password=Secret(abc',
    'password=getPw(1)',
    'password=str,Xy12',
    'password=Any,Zq8',
    'password=any|4kq',
    'password=int;7x',
    'password=str:Xx9',
    'password=Optional[7q]x',
    'password=number=2',
    'password=""hunter2',
    "password=''abc",
    '"password": "hunter2xyz"',
  ];
  for (const input of redacted) {
    it(`redacts ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toContain('[REDACTED:password]');
    });
  }

  it('takes an indented YAML value on the next line', () => {
    expect(redactText('password:\n  hunter2abc').text).toBe('password:\n  [REDACTED:password]');
  });

  it('takes the next line only for a YAML key, not after Python code', () => {
    expect(redactText('db:\n  DB_PASSWORD:\n    hunter2abc').text).toBe(
      'db:\n  DB_PASSWORD:\n    [REDACTED:password]',
    );
    const python = 'if not password:\n    return 404, "not found"';
    expect(redactText(python).text).toBe(python);
  });

  const kept = [
    'def f(kind: str, password: str, x: int) -> None:',
    'def f(password: str) -> None:',
    'def f(password: Optional[str] = None):',
    'password: str | None = None',
    'password = os.environ["DB_PASSWORD"]',
    'const password = process.env.DB_PASSWORD;',
    'password = self.password',
  ];
  for (const input of kept) {
    it(`leaves ${JSON.stringify(input)} alone`, () => {
      expect(redactText(input).text).toBe(input);
    });
  }
});

describe('0.4.0 audit: email and IP gaps', () => {
  it('redacts an IP followed by a sentence period or in a URL path', () => {
    expect(redactText('Server is at 52.1.2.3.').text).toBe('Server is at [REDACTED:ip].');
    expect(redactText('GET /ip/52.1.2.3').text).toBe('GET /ip/[REDACTED:ip]');
    expect(redactText('https://api.x.com/lookup/52.1.2.3').text).toBe(
      'https://api.x.com/lookup/[REDACTED:ip]',
    );
  });

  it('still leaves browser versions alone', () => {
    const ua = 'AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36 Version/17.1.2.3';
    expect(redactText(ua).text).toBe(ua);
  });

  it('redacts an email in a URL query or fragment', () => {
    expect(redactText('https://api.x.com?email=bob@gmail.com').text).toBe(
      'https://api.x.com?email=[REDACTED:email]',
    );
    expect(redactText('https://x.com#bob@gmail.com').text).toBe('https://x.com#[REDACTED:email]');
  });

  it('redacts punycode domains', () => {
    expect(redactText('a@b.xn--p1ai').text).toBe('[REDACTED:email]');
  });
});

describe('deepRedact on object keys', () => {
  it('redacts secrets used as keys and keeps entries apart', () => {
    const { value, hits } = deepRedact({ 'a@corp.com': 1, 'b@corp.com': 2, plain: 3 });
    expect(JSON.stringify(value)).not.toContain('corp.com');
    expect(Object.values(value as object)).toEqual([1, 2, 3]);
    expect(hits).toHaveLength(2);
  });
});
