import { describe, it, expect } from 'vitest';
import {
  localToPortable,
  portableToLocal,
  deepRewrite,
  PROJECT_ROOT_PLACEHOLDER,
  HOME_PLACEHOLDER,
  CLAUDE_STORE_PLACEHOLDER,
  CLAUDE_STORE_KEY_PLACEHOLDER,
} from '../../src/core/paths.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Load fixture expected values
const expectedPath = join(
  import.meta.dirname,
  '..',
  'fixtures',
  'sessions',
  'sample-session.expected.json',
);
const expected = JSON.parse(readFileSync(expectedPath, 'utf-8'));

// --- Path rewriting: local → portable ---

describe('localToPortable', () => {
  const root = '/fake/user/fake-project';
  const home = '/fake/user';

  it('rewrites exact project root', () => {
    expect(localToPortable(root, root, home)).toBe(PROJECT_ROOT_PLACEHOLDER);
  });

  it('rewrites project root followed by subpath', () => {
    expect(localToPortable(`${root}/HW3.ipynb`, root, home)).toBe(
      `${PROJECT_ROOT_PLACEHOLDER}/HW3.ipynb`,
    );
  });

  it('rewrites home directory when not under project root', () => {
    expect(localToPortable('/fake/user/.config/settings', root, home)).toBe(
      `${HOME_PLACEHOLDER}/.config/settings`,
    );
  });

  it('rewrites project root before home (order matters)', () => {
    // The project root is under home. Project root match should win.
    const text = `/fake/user/fake-project/src/main.ts and /fake/user/.bashrc`;
    const result = localToPortable(text, root, home);
    expect(result).toBe(`${PROJECT_ROOT_PLACEHOLDER}/src/main.ts and ${HOME_PLACEHOLDER}/.bashrc`);
  });

  it('does not rewrite partial path matches', () => {
    // /fake/user/fake-project-extra is a DIFFERENT project
    const text = '/fake/user/fake-project-extra/file.ts';
    const result = localToPortable(text, root, home);
    // Should NOT match project root (followed by '-', not '/')
    // But /fake/user IS a valid home prefix match
    expect(result).toBe(`${HOME_PLACEHOLDER}/fake-project-extra/file.ts`);
  });

  it('rewrites path in bash command', () => {
    const cmd = `wc -l "${root}/HW3.ipynb"`;
    expect(localToPortable(cmd, root, home)).toBe(`wc -l "${PROJECT_ROOT_PLACEHOLDER}/HW3.ipynb"`);
  });

  it('rewrites path in cd command', () => {
    const cmd = `cd "${root}" && ls`;
    expect(localToPortable(cmd, root, home)).toBe(`cd "${PROJECT_ROOT_PLACEHOLDER}" && ls`);
  });

  it('rewrites multiple occurrences', () => {
    const text = `${root}/a.ts ${root}/b.ts`;
    expect(localToPortable(text, root, home)).toBe(
      `${PROJECT_ROOT_PLACEHOLDER}/a.ts ${PROJECT_ROOT_PLACEHOLDER}/b.ts`,
    );
  });

  it('leaves text without paths unchanged', () => {
    const text = 'Hello, this is a regular message with no paths.';
    expect(localToPortable(text, root, home)).toBe(text);
  });

  it('handles path in JSON-like string', () => {
    const text = `{"file_path":"${root}/src/main.ts"}`;
    expect(localToPortable(text, root, home)).toBe(
      `{"file_path":"${PROJECT_ROOT_PLACEHOLDER}/src/main.ts"}`,
    );
  });

  // Fixture-driven export expectations
  it('fixture: Read tool_use file_path', () => {
    const exp = expected.export.sample_records.line_4_tool_use_read;
    const input = root + '/HW3.ipynb';
    expect(localToPortable(input, root, home)).toBe(exp.input_file_path);
  });

  it('fixture: Bash tool_use command (wc -l)', () => {
    const exp = expected.export.sample_records.line_6_tool_use_bash;
    const input = `wc -l "${root}/HW3.ipynb"`;
    expect(localToPortable(input, root, home)).toBe(exp.input_command);
  });

  it('fixture: Bash tool_result stdout', () => {
    const exp = expected.export.sample_records.line_7_tool_result_bash;
    const input = `1891 ${root}/HW3.ipynb`;
    expect(localToPortable(input, root, home)).toBe(exp.toolUseResult_stdout);
  });

  it('fixture: cwd field', () => {
    expect(localToPortable(root, root, home)).toBe(PROJECT_ROOT_PLACEHOLDER);
  });
});

// --- Path rewriting: portable → local ---

describe('portableToLocal', () => {
  const root = '/home/neo/work/cool-project';
  const home = '/home/neo';

  it('rewrites PROJECT_ROOT placeholder', () => {
    expect(portableToLocal(PROJECT_ROOT_PLACEHOLDER, root, home)).toBe(root);
  });

  it('rewrites PROJECT_ROOT with subpath', () => {
    expect(portableToLocal(`${PROJECT_ROOT_PLACEHOLDER}/HW3.ipynb`, root, home)).toBe(
      `${root}/HW3.ipynb`,
    );
  });

  it('rewrites HOME placeholder', () => {
    expect(portableToLocal(`${HOME_PLACEHOLDER}/.bashrc`, root, home)).toBe(`${home}/.bashrc`);
  });

  it('rewrites both placeholders in one string', () => {
    const text = `${PROJECT_ROOT_PLACEHOLDER}/a.ts and ${HOME_PLACEHOLDER}/.config`;
    expect(portableToLocal(text, root, home)).toBe(`${root}/a.ts and ${home}/.config`);
  });

  it('leaves text without placeholders unchanged', () => {
    const text = 'No placeholders here';
    expect(portableToLocal(text, root, home)).toBe(text);
  });

  // Fixture-driven import expectations
  it('fixture: Read tool_use file_path', () => {
    const exp = expected.import.sample_records.line_4_tool_use_read;
    expect(portableToLocal(`${PROJECT_ROOT_PLACEHOLDER}/HW3.ipynb`, root, home)).toBe(
      exp.input_file_path,
    );
  });

  it('fixture: Bash tool_result stdout', () => {
    const exp = expected.import.sample_records.line_7_tool_result_bash;
    expect(portableToLocal(`1891 ${PROJECT_ROOT_PLACEHOLDER}/HW3.ipynb`, root, home)).toBe(
      exp.toolUseResult_stdout,
    );
  });

  it('fixture: cwd field', () => {
    const exp = expected.import.sample_records.line_2_user_cwd;
    expect(portableToLocal(PROJECT_ROOT_PLACEHOLDER, root, home)).toBe(exp.cwd);
  });
});

// --- Claude store placeholder ---

describe('CLAUDE_STORE placeholder', () => {
  const root = '/home/alice/projects/myapp';
  const home = '/home/alice';
  const store = '/home/alice/.claude/projects/-home-alice-projects-myapp';

  it('rewrites a path inside the store dir ahead of the HOME rewrite', () => {
    const text = `${store}/memory/foo.md`;
    expect(localToPortable(text, root, home, store)).toBe(
      `${CLAUDE_STORE_PLACEHOLDER}/memory/foo.md`,
    );
  });

  it('still rewrites HOME when the path is outside the store', () => {
    const text = `${home}/.bashrc`;
    expect(localToPortable(text, root, home, store)).toBe(`${HOME_PLACEHOLDER}/.bashrc`);
  });

  it('still rewrites PROJECT_ROOT when the path is under the project', () => {
    const text = `${root}/README.md`;
    expect(localToPortable(text, root, home, store)).toBe(`${PROJECT_ROOT_PLACEHOLDER}/README.md`);
  });

  it('survives a round-trip with a different receiver key', () => {
    const aliceStore = '/home/alice/.claude/projects/-home-alice-projects-myapp';
    const neoStore = '/home/neo/.claude/projects/-home-neo-projects-myapp';
    const neoRoot = '/home/neo/projects/myapp';
    const neoHome = '/home/neo';

    const original = `${aliceStore}/memory/convention.md`;
    const portable = localToPortable(original, root, home, aliceStore);
    expect(portable).toBe(`${CLAUDE_STORE_PLACEHOLDER}/memory/convention.md`);

    const imported = portableToLocal(portable, neoRoot, neoHome, neoStore);
    expect(imported).toBe(`${neoStore}/memory/convention.md`);
  });

  it('no-ops when no store dir is provided', () => {
    const text = `${store}/memory/foo.md`;
    // Without the store arg, HOME rewrite still catches the prefix but
    // the Alice-specific key stays. This is the "broken" case the
    // placeholder exists to fix — documented here so the contract is
    // explicit.
    expect(localToPortable(text, root, home)).toBe(
      `${HOME_PLACEHOLDER}/.claude/projects/-home-alice-projects-myapp/memory/foo.md`,
    );
  });
});

describe('paths in prose', () => {
  const root = '/home/alice/projects/myapp';
  const home = '/home/alice';

  it('rewrites paths the model wraps in markdown or follows with punctuation', () => {
    expect(
      localToPortable('see `/home/alice/projects/myapp` and **/home/alice**', root, home),
    ).toBe(`see \`${PROJECT_ROOT_PLACEHOLDER}\` and **${HOME_PLACEHOLDER}**`);
    expect(localToPortable('PREFIX=/home/alice? yes /home/alice! #/home/alice#', root, home)).toBe(
      `PREFIX=${HOME_PLACEHOLDER}? yes ${HOME_PLACEHOLDER}! #${HOME_PLACEHOLDER}#`,
    );
  });

  it('still leaves a longer sibling path alone', () => {
    expect(localToPortable('/home/alice/projects/myapp.bak', root, home)).toBe(
      `${HOME_PLACEHOLDER}/projects/myapp.bak`,
    );
    expect(localToPortable('/home/alicex/file', root, home)).toBe('/home/alicex/file');
  });
});

describe('CLAUDE_STORE_KEY placeholder', () => {
  const root = '/home/alice/projects/myapp';
  const home = '/home/alice';
  const key = '-home-alice-projects-myapp';
  const store = `/home/alice/.claude/projects/${key}`;

  it('rewrites the store key in scratchpad and task paths under /tmp', () => {
    const text = `Scratchpad: /tmp/claude-1000/${key}/0c1d-sid/scratchpad and /tmp/claude-1000/${key}/0c1d-sid/tasks/x.out`;
    expect(localToPortable(text, root, home, store)).toBe(
      `Scratchpad: /tmp/claude-1000/${CLAUDE_STORE_KEY_PLACEHOLDER}/0c1d-sid/scratchpad and /tmp/claude-1000/${CLAUDE_STORE_KEY_PLACEHOLDER}/0c1d-sid/tasks/x.out`,
    );
  });

  it('rewrites the key as a bare value and at the start of worktree keys', () => {
    const json = `{"project": "${key}", "worktree": "/x/${key}--claude-worktrees-fix"}`;
    expect(localToPortable(json, root, home, store)).toBe(
      `{"project": "${CLAUDE_STORE_KEY_PLACEHOLDER}", "worktree": "/x/${CLAUDE_STORE_KEY_PLACEHOLDER}--claude-worktrees-fix"}`,
    );
  });

  it('leaves the key alone when it is glued to letters or digits', () => {
    for (const text of [`/tmp/x${key}/y`, `/tmp/${key}2/y`]) {
      expect(localToPortable(text, root, home, store)).toBe(text);
    }
  });

  it('does not treat a short key as a token', () => {
    const shortStore = '/home/alice/.claude/projects/-a';
    expect(localToPortable('ls -a /tmp', '/a', home, shortStore)).toBe('ls -a /tmp');
  });

  it('maps the key to the receiver key on import', () => {
    const neoKey = '-Users-neo-work-myapp';
    const neoStore = `/Users/neo/.claude/projects/${neoKey}`;
    const portable = localToPortable(`/tmp/claude-1000/${key}/sid/scratchpad`, root, home, store);
    expect(portableToLocal(portable, '/Users/neo/work/myapp', '/Users/neo', neoStore)).toBe(
      `/tmp/claude-1000/${neoKey}/sid/scratchpad`,
    );
  });
});

// --- Round-trip: local → portable → local ---

describe('round-trip', () => {
  const aliceRoot = '/home/alice/projects/myapp';
  const aliceHome = '/home/alice';
  const neoRoot = '/Users/neo/dev/myapp';
  const neoHome = '/Users/neo';

  it('file path survives export then import', () => {
    const original = `${aliceRoot}/src/index.ts`;
    const portable = localToPortable(original, aliceRoot, aliceHome);
    const imported = portableToLocal(portable, neoRoot, neoHome);
    expect(imported).toBe(`${neoRoot}/src/index.ts`);
  });

  it('bash command survives round-trip', () => {
    const original = `cd "${aliceRoot}" && npm test`;
    const portable = localToPortable(original, aliceRoot, aliceHome);
    const imported = portableToLocal(portable, neoRoot, neoHome);
    expect(imported).toBe(`cd "${neoRoot}" && npm test`);
  });

  it('mixed project + home paths survive round-trip', () => {
    const original = `${aliceRoot}/file.ts and ${aliceHome}/.bashrc`;
    const portable = localToPortable(original, aliceRoot, aliceHome);
    const imported = portableToLocal(portable, neoRoot, neoHome);
    expect(imported).toBe(`${neoRoot}/file.ts and ${neoHome}/.bashrc`);
  });

  it('home-only path survives round-trip', () => {
    const original = `${aliceHome}/.claude/settings.json`;
    const portable = localToPortable(original, aliceRoot, aliceHome);
    const imported = portableToLocal(portable, neoRoot, neoHome);
    expect(imported).toBe(`${neoHome}/.claude/settings.json`);
  });
});

// --- Deep rewrite ---

describe('deepRewrite', () => {
  const rewriter = (s: string) => s.replace('/old/path', '/new/path');

  it('rewrites string values', () => {
    expect(deepRewrite('/old/path/file.ts', rewriter)).toBe('/new/path/file.ts');
  });

  it('rewrites nested object values', () => {
    const input = { cwd: '/old/path', nested: { file: '/old/path/x.ts' } };
    const result = deepRewrite(input, rewriter) as typeof input;
    expect(result.cwd).toBe('/new/path');
    expect(result.nested.file).toBe('/new/path/x.ts');
  });

  it('rewrites array elements', () => {
    const input = ['/old/path/a.ts', '/old/path/b.ts'];
    const result = deepRewrite(input, rewriter) as string[];
    expect(result).toEqual(['/new/path/a.ts', '/new/path/b.ts']);
  });

  it('handles mixed nested structure', () => {
    const input = {
      message: {
        content: [
          { type: 'tool_use', input: { file_path: '/old/path/src/main.ts' } },
          { type: 'text', text: 'See /old/path/README.md' },
        ],
      },
      cwd: '/old/path',
    };
    const result = deepRewrite(input, rewriter) as typeof input;
    expect(result.message.content[0].input.file_path).toBe('/new/path/src/main.ts');
    expect(result.message.content[1].text).toBe('See /new/path/README.md');
    expect(result.cwd).toBe('/new/path');
  });

  it('preserves non-string primitives', () => {
    const input = { count: 42, flag: true, empty: null, cwd: '/old/path' };
    const result = deepRewrite(input, rewriter) as typeof input;
    expect(result.count).toBe(42);
    expect(result.flag).toBe(true);
    expect(result.empty).toBeNull();
    expect(result.cwd).toBe('/new/path');
  });

  it('does not mutate input', () => {
    const input = { cwd: '/old/path' };
    const result = deepRewrite(input, rewriter);
    expect(input.cwd).toBe('/old/path');
    expect((result as typeof input).cwd).toBe('/new/path');
  });
});

// --- Boundary safety: the "auth" problem ---

describe('path-component boundary safety', () => {
  const root = '/home/user/auth';
  const home = '/home/user';

  it('does not rewrite "auth" in "authentication"', () => {
    const text = 'authentication module loaded';
    expect(localToPortable(text, root, home)).toBe(text);
  });

  it('does not rewrite "auth" in "/home/user/auth-service"', () => {
    // auth-service is a DIFFERENT directory than auth
    const text = '/home/user/auth-service/main.ts';
    // home/user/auth is followed by '-' which is a path component char,
    // so it should NOT match as the project root.
    // But /home/user IS a valid match.
    const result = localToPortable(text, root, home);
    expect(result).toBe(`${HOME_PLACEHOLDER}/auth-service/main.ts`);
  });

  it('does rewrite "/home/user/auth" when followed by /', () => {
    const text = '/home/user/auth/controllers/login.ts';
    expect(localToPortable(text, root, home)).toBe(
      `${PROJECT_ROOT_PLACEHOLDER}/controllers/login.ts`,
    );
  });

  it('does rewrite "/home/user/auth" at end of string', () => {
    expect(localToPortable('/home/user/auth', root, home)).toBe(PROJECT_ROOT_PLACEHOLDER);
  });

  it('does rewrite "/home/user/auth" followed by quote', () => {
    const text = '"/home/user/auth"';
    expect(localToPortable(text, root, home)).toBe(`"${PROJECT_ROOT_PLACEHOLDER}"`);
  });

  it('does rewrite "/home/user/auth" followed by space', () => {
    const text = '/home/user/auth is the project';
    expect(localToPortable(text, root, home)).toBe(`${PROJECT_ROOT_PLACEHOLDER} is the project`);
  });
});

describe('where a path ends', () => {
  const toPortable = (s: string) => localToPortable(s, '/home/alice/app', '/home/alice');

  it('rewrites before any character that cannot continue a file name', () => {
    for (const after of ['</cwd>', '[0]', '(x)', '{', '”', '…', '.', '. Then', '...', '/a.ts']) {
      expect(toPortable(`/home/alice/app${after}`)).toBe(`{{PROJECT_ROOT}}${after}`);
    }
  });

  it('leaves longer names alone', () => {
    for (const after of ['-old', '.bak', '_2', 'ş', '@2', '~']) {
      expect(toPortable(`/home/alice/app${after}`)).toBe(`{{HOME}}/app${after}`);
    }
  });

  it('applies to Windows paths too', () => {
    const windows = (s: string) => localToPortable(s, 'C:\\Users\\a\\app', 'C:\\Users\\a');
    expect(windows('<cwd>C:\\Users\\a\\app</cwd>')).toBe('<cwd>{{PROJECT_ROOT}}</cwd>');
    expect(windows('see C:\\Users\\a\\app.')).toBe('see {{PROJECT_ROOT}}.');
  });

  it('rewrites object keys', () => {
    expect(deepRewrite({ '/home/alice/app/a.ts': 1 }, toPortable)).toEqual({
      '{{PROJECT_ROOT}}/a.ts': 1,
    });
  });
});

describe('paths in URLs', () => {
  const linux = ['/home/ali/My App ş', '/home/ali'] as const;
  const windows = ['C:\\Users\\Ali\\My App ş', 'C:\\Users\\Ali'] as const;

  it('recognises escaped paths, whatever was escaped', () => {
    for (const url of ['/home/ali/My%20App%20%C5%9F/a.ts', '/home/ali/My%20App%20%c5%9f/a.ts']) {
      expect(localToPortable(`file://${url}`, ...linux)).toBe('file://{{PROJECT_ROOT}}/a.ts');
    }
    for (const url of ['C:/Users/Ali/My%20App%20%C5%9F/a.ts', 'c%3A/Users/Ali/My%20App%20ş/a.ts']) {
      expect(localToPortable(`file:///${url}`, ...windows)).toBe('file:///{{PROJECT_ROOT}}/a.ts');
    }
    expect(localToPortable('file:///c%3A/Users/Ali/x', ...windows)).toBe('file:///{{HOME}}/x');
  });

  it('does not stop inside a longer escaped name', () => {
    expect(localToPortable('file:///home/ali/My%20App%20%C5%9F%20old', ...linux)).toBe(
      'file://{{HOME}}/My%20App%20%C5%9F%20old',
    );
  });

  it('writes a valid URL on either system', () => {
    for (const url of ['file://{{PROJECT_ROOT}}/a.ts', 'file:///{{PROJECT_ROOT}}/a.ts']) {
      expect(portableToLocal(url, ...linux)).toBe('file:///home/ali/My%20App%20%C5%9F/a.ts');
      expect(portableToLocal(url, ...windows)).toBe('file:///C:/Users/Ali/My%20App%20%C5%9F/a.ts');
    }
  });
});

describe('the Codex home', () => {
  it('has its own placeholder, after the project', () => {
    const out = (s: string) =>
      localToPortable(s, '/data/cx/worktrees/a', '/home/a', undefined, '/data/cx');
    expect(out('/data/cx/skills/x')).toBe('{{CODEX_HOME}}/skills/x');
    expect(out('/data/cx/worktrees/a/f')).toBe('{{PROJECT_ROOT}}/f');
    expect(
      portableToLocal('{{CODEX_HOME}}/skills/x', '/p', '/home/n', undefined, '/home/n/.codex'),
    ).toBe('/home/n/.codex/skills/x');
  });
});
