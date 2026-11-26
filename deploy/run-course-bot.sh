#!/bin/bash
# Запускает бота курса (long-polling). Через pm2, см. docs/runbooks/course-bot.md.
set -e
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/apps/course-bot"
exec node --env-file="$ROOT/.env" --import tsx src/main.ts
