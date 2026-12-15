/**
 * 四语言真实语言服务器夹具生成器（verifier 所有，只写 /private/tmp）。
 *
 * 用法：
 *   node test/e2e/fixtures/language-fixtures.mjs            # 生成、打印清单、清理
 *   node test/e2e/fixtures/language-fixtures.mjs --keep     # 生成并保留（打印 root）
 *   node test/e2e/fixtures/language-fixtures.mjs --root /private/tmp/xxx --keep
 *   node test/e2e/fixtures/language-fixtures.mjs --readonly --keep
 *
 * 作为库使用时调用 `createLanguageFixtures()`，返回：
 *   { root, languages, cleanup, setReadOnly, restoreWritable }
 * 每个语言条目带有 mainFile、files、languageId、expected（定义/引用/悬停/
 * 大纲/诊断的零基位置与断言提示），供真实 LSP 端到端测试直接消费。
 *
 * 夹具只包含最小工程；真实语言服务器可能需要离线与超时设置，见 test/e2e/README.md。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assertUnderTempDir,
  createTempDir,
  removeTempDir,
  setTreeReadOnly,
  makeTreeWritable,
} from '../support/workspace.mjs'

/** 四语言生成内容；键是相对各自语言根目录的路径。 */
export const FIXTURE_FILES = {
  go: {
    'go.mod': 'module example.com/codeintel-fixture\n\ngo 1.22\n',
    'main.go': `package main

import "fmt"

// Greeter formats a greeting.
type Greeter struct {
\tPrefix string
}

// Greet joins the prefix and a name.
func (g Greeter) Greet(name string) string {
\treturn g.Prefix + ", " + name
}

func main() {
\tg := Greeter{Prefix: "Hello"}
\tfmt.Println(g.Greet("world"))
\tundefinedHelper()
}
`,
  },
  rust: {
    'Cargo.toml': `[package]
name = "codeintel-fixture"
version = "0.1.0"
edition = "2021"

[dependencies]

[workspace]
`,
    'src/main.rs': `struct Greeter {
    prefix: String,
}

impl Greeter {
    /// Joins the prefix and a name.
    fn greet(&self, name: &str) -> String {
        format!("{}, {}", self.prefix, name)
    }
}

fn main() {
    let g = Greeter {
        prefix: String::from("Hello"),
    };
    println!("{}", g.greet("world"));
    let broken: i32 = "not a number";
    println!("{}", broken);
}
`,
  },
  typescript: {
    'package.json': JSON.stringify({ name: 'codeintel-fixture', private: true, type: 'module' }, null, 2) + '\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src'],
    }, null, 2) + '\n',
    'src/main.ts': `export interface Greeter {
  prefix: string;
}

export function greet(g: Greeter, name: string): string {
  return \`\${g.prefix}, \${name}\`;
}

const g: Greeter = { prefix: 'Hello' };
const message = greet(g, 'world');
const broken: number = 'not a number';
console.log(message, broken);
`,
  },
  python: {
    'pyrightconfig.json': JSON.stringify({
      typeCheckingMode: 'basic',
      pythonVersion: '3.9',
    }, null, 2) + '\n',
    'main.py': `class Greeter:
    def __init__(self, prefix: str) -> None:
        self.prefix = prefix

    def greet(self, name: str) -> str:
        return f"{self.prefix}, {name}"


def main() -> None:
    g = Greeter("Hello")
    print(g.greet("world"))
    missing_symbol
`,
  },
}

/** 每种语言的展示信息（相对路径与语言标识）。 */
const LANGUAGE_META = {
  go: { languageId: 'go', mainRelative: 'main.go', directory: 'go' },
  rust: { languageId: 'rust', mainRelative: 'src/main.rs', directory: 'rust' },
  typescript: { languageId: 'typescript', mainRelative: 'src/main.ts', directory: 'typescript' },
  python: { languageId: 'python', mainRelative: 'main.py', directory: 'python' },
}

/** 语言顺序（与测试矩阵一致）。 */
export const FIXTURE_LANGUAGE_ORDER = ['go', 'rust', 'typescript', 'python']

/** 文本中字符下标 → 零基 LSP 位置（UTF-16 列；夹具都是 ASCII/BMP）。 */
export function positionAtIndex(text, index) {
  let line = 0
  let lineStart = 0
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) {
      line += 1
      lineStart = cursor + 1
    }
  }
  return { line, character: index - lineStart }
}

/**
 * 查找文本中第 N 次出现的针，返回其内部偏移处的零基位置。
 * @param text - 完整文本
 * @param needle - 要查找的子串
 * @param options.occurrence - 第几次出现（1 基）
 * @param options.within - 相对命中开头的字符偏移
 */
export function positionOf(text, needle, options = {}) {
  const { occurrence = 1, within = 0 } = options
  let index = -1
  let from = 0
  for (let current = 0; current < occurrence; current += 1) {
    index = text.indexOf(needle, from)
    if (index === -1) {
      throw new Error(`needle ${JSON.stringify(needle)} occurrence ${occurrence} not found`)
    }
    from = index + needle.length
  }
  return positionAtIndex(text, index + within)
}

/**
 * 在上下文串里定位子串并返回位置。
 * @param text - 完整文本
 * @param context - 上下文（须唯一或取首次出现）
 * @param needle - 上下文里的目标子串
 */
export function positionWithin(text, context, needle) {
  const contextIndex = text.indexOf(context)
  if (contextIndex === -1) throw new Error(`context ${JSON.stringify(context)} not found`)
  const inner = context.indexOf(needle)
  if (inner === -1) throw new Error(`needle ${JSON.stringify(needle)} not in context`)
  return positionAtIndex(text, contextIndex + inner)
}

/** 取某零基行的文本。 */
export function lineTextAt(text, line) {
  return text.split('\n')[line] ?? ''
}

/** 生成期望断言：位置都相对主文件。 */
function buildExpectations() {
  const goText = FIXTURE_FILES.go['main.go']
  const rustText = FIXTURE_FILES.rust['src/main.rs']
  const tsText = FIXTURE_FILES.typescript['src/main.ts']
  const pyText = FIXTURE_FILES.python['main.py']

  return {
    go: {
      definition: {
        position: positionWithin(goText, 'g.Greet("world")', 'Greet'),
        targetLineIncludes: 'func (g Greeter) Greet',
      },
      references: {
        position: positionWithin(goText, 'func (g Greeter) Greet(', 'Greet'),
        includeDeclaration: true,
        minimum: 2,
      },
      hover: {
        position: positionWithin(goText, 'g.Greet("world")', 'Greet'),
        includes: ['Greet'],
      },
      outline: { includes: ['Greeter', 'Greet', 'main'] },
      diagnostics: {
        line: positionOf(goText, 'undefinedHelper()').line,
        messageMatches: 'undefined.*undefinedHelper|undefinedHelper',
        severity: 'error',
      },
    },
    rust: {
      definition: {
        position: positionWithin(rustText, 'g.greet("world")', 'greet'),
        targetLineIncludes: 'fn greet',
      },
      references: {
        position: positionWithin(rustText, 'fn greet(&self', 'greet'),
        includeDeclaration: true,
        minimum: 2,
      },
      hover: {
        position: positionWithin(rustText, 'g.greet("world")', 'greet'),
        includes: ['greet'],
      },
      outline: { includes: ['Greeter', 'greet', 'main'] },
      diagnostics: {
        line: positionOf(rustText, 'let broken: i32').line,
        messageMatches: 'mismatched types|expected `i32`|expected i32|found `&str`',
        severity: 'error',
      },
    },
    typescript: {
      definition: {
        position: positionWithin(tsText, "const message = greet(g, 'world')", 'greet'),
        targetLineIncludes: 'export function greet',
      },
      references: {
        position: positionWithin(tsText, 'export function greet(', 'greet'),
        includeDeclaration: true,
        minimum: 2,
      },
      hover: {
        position: positionWithin(tsText, "const message = greet(g, 'world')", 'greet'),
        includes: ['greet'],
      },
      outline: { includes: ['Greeter', 'greet'] },
      diagnostics: {
        line: positionOf(tsText, 'const broken: number').line,
        messageMatches: 'TS2322|not assignable to type .number.|Type .string.',
        severity: 'error',
      },
    },
    python: {
      definition: {
        position: positionWithin(pyText, 'print(g.greet("world"))', 'greet'),
        targetLineIncludes: 'def greet',
      },
      references: {
        position: positionWithin(pyText, 'def greet(self', 'greet'),
        includeDeclaration: true,
        minimum: 2,
      },
      hover: {
        position: positionWithin(pyText, 'print(g.greet("world"))', 'greet'),
        includes: ['greet'],
      },
      outline: { includes: ['Greeter', 'greet', 'main'] },
      diagnostics: {
        line: positionOf(pyText, 'missing_symbol').line,
        messageMatches: 'missing_symbol',
        severity: 'error',
      },
    },
  }
}

const EXPECTATIONS = buildExpectations()

/**
 * 生成四语言夹具。
 * @param {object} [options]
 * @param {string} [options.root] 指定 /private/tmp 下的空目录/不存在目录；缺省每次新建唯一目录
 * @returns {{root: string, languages: Record<string, object>, cleanup: () => void, setReadOnly: () => void, restoreWritable: () => void, manifest: object}}
 */
export function createLanguageFixtures(options = {}) {
  let root
  if (options.root !== undefined) {
    root = assertUnderTempDir(options.root)
    if (existsSync(root)) {
      if (!statSync(root).isDirectory()) throw new Error(`fixture root is not a directory: ${root}`)
      if (readdirSync(root).length > 0) throw new Error(`fixture root is not empty: ${root}`)
    } else {
      mkdirSync(root, { recursive: true })
    }
  } else {
    root = createTempDir(options.prefix ?? 'dsh-code-intel-lang')
  }

  const languages = {}
  for (const language of FIXTURE_LANGUAGE_ORDER) {
    const meta = LANGUAGE_META[language]
    const languageRoot = join(root, meta.directory)
    mkdirSync(languageRoot, { recursive: true })
    const files = []
    for (const [relativePath, content] of Object.entries(FIXTURE_FILES[language])) {
      const path = join(languageRoot, relativePath)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
      files.push({ relative: relativePath, path })
    }
    languages[language] = {
      language,
      languageId: meta.languageId,
      root: languageRoot,
      mainRelative: meta.mainRelative,
      mainFile: join(languageRoot, meta.mainRelative),
      files,
      expected: EXPECTATIONS[language],
    }
  }

  const manifest = {
    root,
    languages: Object.fromEntries(Object.entries(languages).map(([language, entry]) => [language, {
      languageId: entry.languageId,
      root: entry.root,
      mainFile: entry.mainFile,
      mainRelative: entry.mainRelative,
      files: entry.files.map(file => file.relative),
      expected: entry.expected,
    }])),
    files: FIXTURE_LANGUAGE_ORDER.flatMap(language => languages[language].files.map(file => (
      relative(root, file.path).split(sep).join('/')
    ))),
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    removeTempDir(root)
  }
  return {
    root,
    languages,
    manifest,
    cleanup,
    setReadOnly: () => setTreeReadOnly(root),
    restoreWritable: () => makeTreeWritable(root),
  }
}

/** 解析 CLI 参数。 */
function parseArgs(argv) {
  const out = { keep: false, readonly: false, root: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--keep') out.keep = true
    else if (arg === '--readonly') out.readonly = true
    else if (arg === '--root') {
      out.root = argv[index + 1]
      index += 1
    } else if (arg.startsWith('--root=')) {
      out.root = arg.slice('--root='.length)
    }
  }
  return out
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2))
  const fixtures = createLanguageFixtures({ root: args.root })
  try {
    if (args.readonly) fixtures.setReadOnly()
    const summary = {
      root: fixtures.root,
      readonly: args.readonly,
      kept: args.keep,
      languages: Object.fromEntries(Object.entries(fixtures.languages).map(([language, entry]) => [language, {
        root: entry.root,
        mainFile: entry.mainFile,
        files: entry.files.map(file => file.path),
        expected: entry.expected,
      }])),
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    if (!args.keep) {
      fixtures.restoreWritable()
      fixtures.cleanup()
    }
  } catch (error) {
    fixtures.restoreWritable()
    fixtures.cleanup()
    throw error
  }
}
