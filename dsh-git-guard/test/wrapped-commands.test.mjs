/**
 * 包装后的 git 调用:识别按可执行名进行,不再依赖「前缀包装词」白名单。
 *
 * 这些形态过去会漏判 —— 例如 `timeout 180 git push` 的主命令被当成 `timeout`,整段不介入。
 * 现在只要段里出现一枚 git 可执行 token(含路径与 `.exe`),就按它后面的子命令判定;
 * 纯文本命令(echo / grep / rg …)的参数只是字样,不误判。
 *
 * 运行:`node test/wrapped-commands.test.mjs`(或 pnpm test 跑全部)。
 */
import assert from 'node:assert/strict'
import { createHarness } from './helpers.mjs'

const { decide } = createHarness()

// 包装器不再影响识别:timeout / gtimeout / nice / ionice / xargs / env / strace / ssh / docker。
for (const command of [
  'timeout 180 git push origin main',
  'timeout 180 git push origin main 2>&1 | tail -15',
  'timeout 5 git commit -m x',
  'gtimeout 30 git push',
  'nice -n 10 git push',
  'ionice -c3 git push',
  'xargs git push',
  'env -i git push',
  'strace -f git push',
  'ssh deploy@example.com git push origin main',
  'docker exec ci git push',
  'timeout 10 /usr/bin/git push',
  'timeout 5 git.exe push',
]) {
  const decision = await decide(command)
  assert.equal(decision?.kind, 'ask', `ask(包装): ${command}`)
  assert.match(decision?.reason ?? '', /许可/, 'ask reason 告知需用户许可')
}

// shell 执行载荷:短选项簇(`-lc` / `-ec`)与 Windows 的 `/k` 也要解析。
for (const command of [
  'bash -lc "git clean -fd"',
  'bash -ec "git push"',
  'timeout 10 bash -c "git push --force"',
  'cmd /k git push',
]) {
  const decision = await decide(command)
  assert.equal(decision?.kind, 'ask', `ask(shell 载荷): ${command}`)
  assert.match(decision?.reason ?? '', /许可/, 'ask reason 告知需用户许可')
}

// 包装后的破坏性形态仍给出更具体的文案。
for (const [command, pattern] of [
  ['timeout 30 git push --force', /--force/],
  ['timeout 30 git reset --hard HEAD~1', /reset --hard/],
  ['xargs git clean -fd', /删除未跟踪/],
]) {
  const decision = await decide(command)
  assert.equal(decision?.kind, 'ask', `ask(包装 + 破坏性): ${command}`)
  assert.match(decision?.reason ?? '', pattern, `包装后的破坏性文案: ${command}`)
}

// 纯文本命令的参数不会被执行:git 只是被打印 / 搜索 / 查看的字样时不介入。
for (const command of [
  'echo git push',
  'printf "%s\\n" git push',
  'grep -rn git .',
  'rg git',
  'cat .git/config',
  'which git',
  'ls git',
  'git log --grep=git',
  'git status',
  'timeout 5 git status',
]) {
  const decision = await decide(command)
  assert.equal(decision?.kind, 'allow', `allow(纯文本/不敏感): ${command}`)
  assert.equal(decision?.passthrough, true, `allow 由 next() 放行: ${command}`)
}

// git 只是被安装 / 建目录的名字、后面没有子命令时不会误弹:没有子命令就没有敏感操作。
for (const command of ['apt install git', 'mkdir git']) {
  const decision = await decide(command)
  assert.equal(decision?.kind, 'allow', `allow(无子命令的 git 字样): ${command}`)
}

console.log('wrapped-commands checks passed')
