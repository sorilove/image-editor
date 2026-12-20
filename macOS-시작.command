#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
umask 077
mkdir -p data/logs
server_running(){
  [[ -f data/server.pid ]] || return 1
  local pid="$(cat data/server.pid)"
  [[ "$pid" == <-> ]] && kill -0 "$pid" 2>/dev/null &&
    [[ "$(ps -p "$pid" -o command=)" == *"node dist/server/main.js"* ]] &&
    [[ "$(lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')" == "$PWD" ]]
}
if ! server_running; then
  if [[ ! -f dist/server/main.js || ! -x .venv/bin/python ]]; then
    print "macOS-설치.command를 먼저 실행해 주세요."
    exit 1
  fi
  if [[ "${1:-}" != "--no-open" ]]; then
    (for retry in {1..60}; do
      sleep .2
      if server_running; then open http://127.0.0.1:3738/; break; fi
    done) &
  fi
  print "이 창을 열어 두세요. 종료하려면 macOS-종료.command 또는 Control+C를 사용하세요."
  exec node dist/server/main.js
fi
print "Atelier http://127.0.0.1:3738"
if [[ "${1:-}" != "--no-open" ]]; then open http://127.0.0.1:3738/; fi
