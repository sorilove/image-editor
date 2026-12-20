#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ ! -f data/server.pid ]]; then print "이미 종료되었습니다."; exit 0; fi
pid="$(cat data/server.pid)"
if [[ "$pid" == <-> && "$(ps -p "$pid" -o command=)" == *"node dist/server/main.js"* && "$(lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')" == "$PWD" ]]; then
  kill -TERM "$pid"
  for retry in {1..1300}; do
    if ! kill -0 "$pid" 2>/dev/null; then print "Atelier를 종료했습니다."; exit 0; fi
    sleep .1
  done
  print "아직 종료를 확인하지 못했습니다. Atelier를 실행한 터미널을 확인하세요."
  exit 1
else
  print "이 폴더의 실행 중인 서버를 찾지 못했습니다."
fi
