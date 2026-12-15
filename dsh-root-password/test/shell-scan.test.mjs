/**
 * shell 词法扫描：该拦的 sudo 调用要拦住，文字参数 / 注释 / 查询命令不误拦。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { scanCommandForSudo } from '../src/host/shell-scan.ts'

const blocked = [
  ['直接 sudo', 'sudo id'],
  ['绝对路径 sudo', '/usr/bin/sudo id'],
  ['带参数 sudo', 'sudo -u root whoami'],
  ['分号后', 'echo hi; sudo id'],
  ['&& 后', 'echo hi && sudo id'],
  ['管道到 sudo', 'cat x | sudo tee /etc/x'],
  ['换行后', 'echo hi\nsudo id'],
  ['赋值前缀', 'FOO=1 sudo id'],
  ['env 前缀', 'env FOO=1 sudo id'],
  ['env -u 带值', 'env -u PATH sudo id'],
  ['command 前缀', 'command sudo id'],
  ['exec 前缀', 'exec sudo id'],
  ['timeout 前缀', 'timeout 5 sudo id'],
  ['timeout -s 带值', 'timeout -s KILL 5 sudo id'],
  ['nice 前缀', 'nice -n 10 sudo id'],
  ['xargs 前缀', 'xargs -I {} sudo id'],
  ['time 前缀', 'time -p sudo id'],
  ['bash -c', "bash -c 'sudo id'"],
  ['sh -lc', 'sh -lc "sudo id"'],
  ['zsh -c', "zsh -c 'sudo id'"],
  ['bash -c 组合命令', "bash -c 'echo sudo; sudo id'"],
  ['eval 单引号', "eval 'sudo id'"],
  ['eval 裸参数', 'eval sudo id'],
  ['su -c', "su -c 'sudo id'"],
  ['命令替换', 'echo "$(sudo id)"'],
  ['裸命令替换', '$(sudo id)'],
  ['反引号', 'echo `sudo id`'],
  ['进程替换', 'cat <(sudo id)'],
  ['echo 管道给 sh', "echo 'sudo id' | sh"],
  ['printf 管道给 bash', "printf 'sudo %s' id | bash"],
  ['括号子 shell', '(sudo id)'],
  ['花括号组', '{ sudo id; }'],
  ['if 分支', 'if true; then sudo id; fi'],
  ['重定向前命令', '2>/dev/null sudo id'],
  ['find -exec', 'find . -exec sudo id \\;'],
  ['find -exec sh -c', "find . -exec sh -c 'sudo id' \\;"],
  ['source 替换', 'x=$(sudo id); echo "$x"'],
]

const allowed = [
  ['echo sudo', 'echo sudo'],
  ['echo 引号里的 sudo', "echo 'sudo id'"],
  ['printf 文本', "printf 'sudo id\\n'"],
  ['grep 参数', 'grep -n sudo file'],
  ['grep 引号参数', 'grep -n "sudo id" file'],
  ['man sudo', 'man sudo'],
  ['which sudo', 'which sudo'],
  ['type sudo', 'type sudo'],
  ['command -v sudo', 'command -v sudo'],
  ['command -V sudo', 'command -V sudo'],
  ['赋值值', 'VAR=sudo echo hi'],
  ['注释', '# sudo id'],
  ['行尾注释', 'echo hi # sudo id'],
  ['here-doc 正文', 'cat <<EOF\nsudo id\nEOF'],
  ['here-doc 引号分隔符', "cat <<'EOF'\nsudo id\nEOF"],
  ['here-doc -', 'cat <<-EOF\n\tsudo id\n\tEOF'],
  ['bash -c echo', "bash -c 'echo sudo'"],
  ['bash -c grep', "bash -c 'grep sudo file'"],
  ['bash -c sudoers', "bash -c 'sudoers --help'"],
  ['echo 管道给 grep', 'echo sudo | grep sudo'],
  ['命令替换里只有 echo', 'echo "$(echo sudo)"'],
  ['chmod 参数', 'chmod +x sudo'],
  ['命令名相似', 'sudoers --help'],
  ['sudoedit 不在范围', 'sudoedit file'],
  ['字符串里的分隔符', "printf '%s' 'a; sudo id'"],
  ['空命令', '   '],
]

for (const [why, command] of blocked) {
  test(`拦截：${why}`, () => {
    assert.equal(scanCommandForSudo(command), true, command)
  })
}

for (const [why, command] of allowed) {
  test(`放行：${why}`, () => {
    assert.equal(scanCommandForSudo(command), false, command)
  })
}

test('here-doc 之后的真实命令仍会扫描', () => {
  assert.equal(scanCommandForSudo('cat <<EOF\nsudo id\nEOF\nsudo id'), true)
})

test('重定向目标里的 sudo 不算命令', () => {
  assert.equal(scanCommandForSudo('cat x > sudo'), false)
})

test('find -exec 后不是 sudo 的命令不误判', () => {
  assert.equal(scanCommandForSudo('find . -exec grep sudo file \\;'), false)
})
