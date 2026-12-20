#!/bin/zsh
set -eu
cd "${0:A:h}"
umask 077
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
npm run setup:engine
print "설치가 끝났습니다. macOS-시작.command를 실행하세요."
