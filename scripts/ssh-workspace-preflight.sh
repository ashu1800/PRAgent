set -eu

cli=$(realpath -- "$1")
client=$(realpath -- "$2")
model=$(realpath -- "$(dirname -- "$0")/remote-workspace-model-fixture.py")
fixture_home=$(realpath -- "$HOME")
fixture=$(mktemp -d "$fixture_home/.pragent-ssh-fixture.XXXXXXXX")
workspace="$fixture/workspace ü 'one'"
profile="$fixture/profile"
user=$(id -un)

cleanup() {
  if test -n "${SSH_AGENT_PID:-}"; then ssh-agent -k >/dev/null || :; fi
  if test -n "${model_pid:-}"; then kill "$model_pid" 2>/dev/null || :; fi
  if test -s "$fixture/sshd.pid"; then sudo kill "$(cat "$fixture/sshd.pid")" 2>/dev/null || :; fi
  case "$fixture" in "$fixture_home"/.pragent-ssh-fixture.????????) rm -rf -- "$fixture" ;; esac
}
trap cleanup EXIT

mkdir -- "$workspace" "$profile"
printf 'Remote runtime canary\r\n工作区\r\n' >"$workspace/remote runtime.txt"
git -C "$workspace" init -q -b remote-fixture
python3 "$model" "$fixture/model.port" >"$fixture/model.log" 2>&1 &
model_pid=$!
for attempt in $(seq 1 50); do test ! -s "$fixture/model.port" || break; sleep .1; done
model_port=$(cat "$fixture/model.port")
printf '%s\n' '{"defaultProvider":"fixture","defaultModel":"m","permissionMode":"full"}' >"$profile/settings.json"
printf '{"providers":{"fixture":{"baseUrl":"http://127.0.0.1:%s","api":"openai-completions","apiKey":"test-only-key","models":[{"id":"m","contextWindow":65536}]}}}\n' "$model_port" >"$profile/models.json"

wrapper="$fixture/start-cli"
printf '#!/bin/sh\nprintf "%%s\\n" "$$" > "%s/cli.pid"\nexec env PRAGENT_AGENT_DIR="%s" "%s" "$@"\n' "$fixture" "$profile" "$cli" >"$wrapper"
chmod 700 -- "$wrapper"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/wrong-host"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client"
unset SSH_AUTH_SOCK SSH_AGENT_PID
eval "$(ssh-agent -s)" >/dev/null
ssh-add "$fixture/client" >/dev/null
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat >"$fixture/sshd.conf" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $fixture/host
PidFile $fixture/sshd.pid
AuthorizedKeysFile $fixture/client.pub
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers $user
DisableForwarding yes
UsePAM yes
EOF
sudo install -d -m 755 /run/sshd
sudo /usr/sbin/sshd -f "$fixture/sshd.conf" -E "$fixture/sshd.log"
if ! timeout 65 "$client" ssh "$user" "$port" "$fixture/host.pub" "$fixture/wrong-host.pub" "$wrapper" "$workspace" 'remote runtime.txt'; then
  sudo cat -- "$fixture/sshd.log"
  cat -- "$fixture/model.log"
  exit 1
fi
