#!/usr/bin/env bash
# 可选的一次性配置脚本：由用户在本机手动运行；插件本身绝不调用它，也不会修改远端 sudoers。
#
# 作用：逐台通过 ssh -t 登录迷你主机，交互式输入该主机的 sudo 密码，写入只允许
# SSH_USER 免密执行 `shutdown -h now` 的 sudoers 片段
# /etc/sudoers.d/dsh-host-monitor-power，并用 visudo -c 校验。
# 配置成功后，dsh-host-monitor 的关机按钮（远端执行 sudo -n shutdown -h now）才可用；
# 未配置前关机请求会返回 502 SHUTDOWN_FAILED，message 为“免密 sudo 不可用”。
#
# 用法（在插件目录或用绝对路径运行）：
#   scripts/setup-shutdown-sudo.sh                 # 默认逐台处理 ubuntu1–ubuntu5
#   scripts/setup-shutdown-sudo.sh ubuntu1 ubuntu2 # 只处理指定主机
#
# 环境变量：
#   SSH_USER  远端登录用户名，默认 lgzzz
#   SSH_OPTS  追加给 ssh 的选项（例如 "-p 2222"）
#
# 脚本不会保存密码，也不会使用 BatchMode；每台主机的 sudo 密码由终端交互输入。
set -euo pipefail

SSH_USER="${SSH_USER:-lgzzz}"
SUDOERS_FILE='/etc/sudoers.d/dsh-host-monitor-power'
RULE="${SSH_USER} ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now"

if ! printf '%s' "$SSH_USER" | grep -Eq '^[A-Za-z0-9._-]+$'; then
  echo "SSH_USER 含非法字符：$SSH_USER" >&2
  exit 2
fi

if [ "$#" -gt 0 ]; then
  HOSTS=("$@")
else
  HOSTS=(ubuntu1 ubuntu2 ubuntu3 ubuntu4 ubuntu5)
fi

for host in "${HOSTS[@]}"; do
  case "$host" in
    -*) echo "非法主机名：$host" >&2; exit 2 ;;
  esac
done

echo "将为以下主机写入 $SUDOERS_FILE（规则：$RULE）：${HOSTS[*]}"
echo "每台主机都会提示输入该主机的 sudo 密码；按 Ctrl-C 可中止。"
# 远端命令：临时文件写入规则 → sudo install 放到 sudoers.d（440）→ visudo -c 校验 → 尝试确认免密规则生效。
REMOTE="set -e
rule='${RULE}'
tmp=\$(mktemp)
trap 'rm -f \"\$tmp\"' EXIT
printf '%s\\n' \"\$rule\" > \"\$tmp\"
sudo install -o root -g root -m 440 \"\$tmp\" '${SUDOERS_FILE}'
sudo visudo -c
if sudo -n -l /usr/sbin/shutdown >/dev/null 2>&1; then
  echo 'sudoers 已生效：免密 shutdown 可用'
else
  echo '警告：sudo -n -l /usr/sbin/shutdown 未通过，请检查 sudoers 命令路径是否与实际 shutdown 路径一致'
fi
echo '完成。可运行 ssh ${SSH_USER}@<主机> sudo -n -l /usr/sbin/shutdown 复核。'"

for host in "${HOSTS[@]}"; do
  echo "==> 配置 ${host}（用户 ${SSH_USER}）"
  # shellcheck disable=SC2086
  ssh -t ${SSH_OPTS:-} -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "${SSH_USER}@${host}" "$REMOTE"
done

echo "全部主机处理完成。"
