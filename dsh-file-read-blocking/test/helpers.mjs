/**
 * 测试装置：临时工作区（受保护文件 / 目录 / 脚本 / 符号链接）、假 ctx 与判定入口。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 pnpm test）。
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */

import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import guard from '../index.ts'

/** 建一个临时工作区，里面有一份秘密、一个公开文件、一个秘密目录、一个脚本与一个符号链接。 */
export function createWorkspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-file-read-guard-')))
  const secret = join(root, 'secret.txt')
  const publicFile = join(root, 'public.txt')
  const secretDir = join(root, 'secrets')
  const nested = join(secretDir, 'inner.txt')
  const script = join(root, 'deploy.sh')
  const link = join(root, 'link-to-secret.txt')
  writeFileSync(secret, 'TOP SECRET\n')
  writeFileSync(publicFile, 'hello\n')
  mkdirSync(secretDir)
  writeFileSync(nested, 'NESTED SECRET\n')
  writeFileSync(script, `cat ${secret}\n`)
  symlinkSync(secret, link)

  // 目录名规则用的小仓库：sub/tmp 与 sub/.tmp 是要保护内容的目录，sub/normal.txt 不受影响。
  const repo = join(root, 'repo')
  const repoSub = join(repo, 'sub')
  const repoNormal = join(repoSub, 'normal.txt')
  const repoTmp = join(repoSub, 'tmp')
  const repoTmpNested = join(repoTmp, 'nested')
  const repoTmpFile = join(repoTmp, 'secret.txt')
  const repoTmpDeep = join(repoTmpNested, 'deep.txt')
  const repoDotTmp = join(repoSub, '.tmp')
  const repoDotTmpFile = join(repoDotTmp, 'hidden.txt')
  mkdirSync(repoTmpNested, { recursive: true })
  mkdirSync(repoDotTmp, { recursive: true })
  writeFileSync(repoNormal, 'normal\n')
  writeFileSync(repoTmpFile, 'TMP SECRET\n')
  writeFileSync(repoTmpDeep, 'DEEP TMP SECRET\n')
  writeFileSync(repoDotTmpFile, 'DOT TMP SECRET\n')

  return {
    root, secret, publicFile, secretDir, nested, script, link,
    repo, repoSub, repoNormal, repoTmp, repoTmpNested, repoTmpFile, repoTmpDeep, repoDotTmp, repoDotTmpFile,
  }
}

/**
 * 装一套假 ctx 并调用插件 apply，返回判定入口。
 * @param options - `config` 是插件配置；`cwd` 存在时给每条调用挂上带工作目录的会话。
 */
export function createHarness({ config, cwd } = {}) {
  const listeners = new Map()
  const warnings = []
  const ctx = {
    on(event, listener) {
      listeners.set(event, listener)
      return () => true
    },
    get(service) {
      if (service !== 'workingDirectory' || cwd === undefined) return undefined
      return { get: () => cwd }
    },
    logger: {
      info() {},
      warn(message) {
        warnings.push(message)
      },
      error() {},
    },
  }
  guard.apply(ctx, config ?? {})
  const hook = listeners.get('tools/pre-execute')

  /**
   * 跑一次前置门禁。
   * @returns `{ decision, allowed }`：`allowed` 表示原样交给了 `next()`。
   */
  const decide = async (name, args) => {
    const agent = cwd === undefined ? undefined : { session: { id: 'test-session' } }
    let allowed = false
    // 空配置时插件不注册监听：等同于全部放行。
    if (hook === undefined) return { decision: undefined, allowed: true }
    const decision = await hook(
      { name, arguments: args, agent },
      async () => {
        allowed = true
        return { kind: 'allow' }
      },
    )
    return { decision, allowed }
  }
  return { decide, warnings }
}
