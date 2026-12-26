import { describe, expect, it } from 'vitest';
import { isWindowsPath, localToPortable, portableToLocal } from '../../src/core/paths.js';
import { shellQuote } from '../../src/core/codePatch.js';

const ROOT = 'C:\\Users\\Alice Doe\\code\\app';
const HOME = 'C:\\Users\\Alice Doe';
const STORE = `${HOME}\\.claude\\projects\\C--Users-Alice-Doe-code-app`;
const out = (s: string) => localToPortable(s, ROOT, HOME, STORE);
const esc = (s: string) => JSON.stringify(s).slice(1, -1);

const NEO = 'D:\\work\\app';
const NEO_HOME = 'C:\\Users\\neo';
const NEO_STORE = `${NEO_HOME}\\.claude\\projects\\D--work-app`;
const toWindows = (s: string) => portableToLocal(s, NEO, NEO_HOME, NEO_STORE);
const toLinux = (s: string) =>
  portableToLocal(s, '/home/neo/app', '/home/neo', '/home/neo/.claude/projects/-home-neo-app');

describe('export from Windows', () => {
  const same: Array<[string, string]> = [
    [ROOT, '{{PROJECT_ROOT}}'],
    [`${ROOT}\\src\\a.py`, '{{PROJECT_ROOT}}/src/a.py'],
    [`${ROOT}\\My Docs\\a b.txt`, '{{PROJECT_ROOT}}/My Docs/a b.txt'],
    ['c:\\users\\alice doe\\CODE\\app\\x.ts', '{{PROJECT_ROOT}}/x.ts'],
    ['C:/Users/Alice Doe/code/app/src/a.py', '{{PROJECT_ROOT}}/src/a.py'],
    ['cd "/c/Users/Alice Doe/code/app/src" && ls', 'cd "{{PROJECT_ROOT}}/src" && ls'],
    ['ls "/mnt/c/Users/Alice Doe/code/app"', 'ls "{{PROJECT_ROOT}}"'],
    [
      `see ${ROOT}\\src\\a.py, then ${HOME}\\notes.md`,
      'see {{PROJECT_ROOT}}/src/a.py, then {{HOME}}/notes.md',
    ],
    [`Error in ${ROOT}\\a.py:12:3`, 'Error in {{PROJECT_ROOT}}/a.py:12:3'],
    [`${STORE}\\memory\\x.md`, '{{CLAUDE_STORE}}/memory/x.md'],
    [
      `${HOME}\\AppData\\Local\\Temp\\claude\\c--users-alice-doe-code-app\\s1`,
      '{{HOME}}/AppData/Local/Temp/claude/{{CLAUDE_STORE_KEY}}/s1',
    ],
  ];
  for (const [input, expected] of same) {
    it(JSON.stringify(input), () => expect(out(input)).toBe(expected));
  }

  it('handles paths inside embedded JSON, at any escaping depth', () => {
    const once = JSON.stringify({ p: `${ROOT}\\src\\a.py`, t: 'x' });
    expect(out(once)).toBe('{"p":"{{PROJECT_ROOT}}/src/a.py","t":"x"}');
    const twice = JSON.stringify({ inner: once });
    expect(JSON.parse(JSON.parse(out(twice)).inner)).toEqual({
      p: '{{PROJECT_ROOT}}/src/a.py',
      t: 'x',
    });
  });

  it('does not take an escaped newline after a path for a component', () => {
    const text = `${esc(ROOT)}\\nNext line`;
    expect(out(text)).toBe('{{PROJECT_ROOT}}\\nNext line');
  });

  it('leaves lookalikes, other backslashes and other drives alone', () => {
    for (const s of [
      'D:\\Users\\Alice Doe\\code\\app\\x',
      'C:\\Users\\Alice Doerr\\x',
      'the app has a regex \\d+\\s',
      'https://example.com/c/Users/Alice',
    ]) {
      expect(out(s)).toBe(s);
    }
    expect(out(`${ROOT}2\\x.ts`)).toBe('{{HOME}}/code/app2/x.ts');
    expect(out(`run ${ROOT}\\a.exe | sed s/\\t//`)).toBe(
      'run {{PROJECT_ROOT}}/a.exe | sed s/\\t//',
    );
  });

  it('leaves nothing of the sender behind', () => {
    const all = same
      .map(([i]) => out(i))
      .join('\n')
      .toLowerCase();
    expect(all).not.toContain('alice');
  });

  it('stays fast on long text', () => {
    const started = Date.now();
    out('C:\\Users\\Alice Doe\\'.repeat(20_000));
    out('\\'.repeat(200_000) + 'app');
    out('C:' + '\\'.repeat(200_000) + 'Users app');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('import on Windows', () => {
  it('writes a string that is only a path with backslashes', () => {
    expect(toWindows('{{PROJECT_ROOT}}')).toBe('D:\\work\\app');
    expect(toWindows('{{PROJECT_ROOT}}/My Docs/a.py')).toBe('D:\\work\\app\\My Docs\\a.py');
    expect(toWindows('{{CLAUDE_STORE}}/memory/x.md')).toBe(`${NEO_STORE}\\memory\\x.md`);
  });

  it('uses forward slashes in commands, prose and embedded JSON', () => {
    expect(toWindows('cd {{PROJECT_ROOT}}/src && ls')).toBe('cd D:/work/app/src && ls');
    expect(toWindows('{{HOME}}/bin/tool --out /tmp/x')).toBe('C:/Users/neo/bin/tool --out /tmp/x');
    expect(JSON.parse(toWindows('{"p":"{{PROJECT_ROOT}}/a"}'))).toEqual({ p: 'D:/work/app/a' });
  });
});

describe('across systems', () => {
  it('Windows to Linux, Linux to Windows, and back', () => {
    expect(toLinux(out(`${ROOT}\\src\\a.py`))).toBe('/home/neo/app/src/a.py');
    const fromLinux = localToPortable('/home/al/app/src/a.py', '/home/al/app', '/home/al');
    expect(toWindows(fromLinux)).toBe('D:\\work\\app\\src\\a.py');
    const back = localToPortable(toWindows(fromLinux), NEO, NEO_HOME, NEO_STORE);
    expect(back).toBe(fromLinux);
  });

  it('supports a project on a network share', () => {
    const share = '\\\\nas\\team\\app';
    expect(localToPortable(`${share}\\src\\a.py`, share, HOME)).toBe('{{PROJECT_ROOT}}/src/a.py');
    expect(localToPortable(`see ${esc(share)}\\\\src`, share, HOME)).toBe(
      'see {{PROJECT_ROOT}}/src',
    );
  });
});

describe('helpers', () => {
  it('isWindowsPath', () => {
    for (const p of ['C:\\x', 'c:/x', '\\\\nas\\x']) expect(isWindowsPath(p), p).toBe(true);
    for (const p of ['/home/x', '{{HOME}}', 'https://x', 'C:'])
      expect(isWindowsPath(p), p).toBe(false);
  });
  it('shellQuote writes Windows paths every shell accepts', () => {
    expect(shellQuote('C:\\Users\\neo\\x.patch')).toBe('C:/Users/neo/x.patch');
    expect(shellQuote('C:\\Users\\Neo A\\x.patch')).toBe('"C:/Users/Neo A/x.patch"');
  });
});

describe('after an escaped line break', () => {
  it('still sees the path', () => {
    const out = (s: string) =>
      localToPortable(s, 'C:\\Users\\a\\app', 'C:\\Users\\a', 'C:\\s\\C--Users-a-app');
    expect(out(String.raw`Name\r\nC:\\Users\\a\\Desktop\r\n/c/Users/a/app`)).toBe(
      String.raw`Name\r\n{{HOME}}/Desktop\r\n{{PROJECT_ROOT}}`,
    );
    expect(out(String.raw`x\nC--Users-a-app`)).toBe(String.raw`x\n{{CLAUDE_STORE_KEY}}`);
    expect(localToPortable(String.raw`x\n-home-al-app`, '/p', '/h', '/s/-home-al-app')).toBe(
      String.raw`x\n{{CLAUDE_STORE_KEY}}`,
    );
  });

  it('sees it after a colour code, and in a file URL from WSL', () => {
    const out = (s: string) => localToPortable(s, 'C:\\Users\\a\\app', 'C:\\Users\\a');
    expect(out('\u001b[2mC:\\Users\\a\\x\u001b[?25hC:/Users/a')).toBe(
      '\u001b[2m{{HOME}}/x\u001b[?25h{{HOME}}',
    );
    expect(out('file:///mnt/c/users/a/x')).toBe('file://{{HOME}}/x');
    expect(out('https://x.org/c/Users/a')).toBe('https://x.org/c/Users/a');
  });
});
