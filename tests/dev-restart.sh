#!/bin/sh
# Local helper: stop any running dev server, reset local D1/R2 state, build the UI, start `wrangler dev` (offline config,
# no Vectorize binding -> in-D1 vector store) in the background on 127.0.0.1:8787.
cd "$(dirname "$0")/.."
ps -eo pid,args | awk '/node_modules\/.*(wrangler|workerd)/ && !/awk/ {print $1}' | xargs -r kill 2>/dev/null
sleep 1
rm -rf .wrangler/state
[ -f .dev.vars ] || cp .dev.vars.example .dev.vars
grep -q '^SLACK_API_BASE=' .dev.vars || echo "SLACK_API_BASE=http://127.0.0.1:${MOCK_PORT:-8799}/slack/api" >> .dev.vars
if [ "${SKIP_BUILD:-0}" != "1" ]; then npm run -s build:ui >/tmp/support-agent-build.log 2>&1 || { echo "UI build failed"; tail -20 /tmp/support-agent-build.log; exit 1; }; fi
npx wrangler d1 migrations apply support-agent --local -c wrangler.local.jsonc >/tmp/support-agent-migrate.log 2>&1 || { echo "migrations failed"; tail -20 /tmp/support-agent-migrate.log; exit 1; }
nohup npx wrangler dev -c wrangler.local.jsonc --port 8787 --ip 127.0.0.1 > /tmp/support-agent-dev.log 2>&1 &
for i in $(seq 1 60); do curl -sf http://127.0.0.1:8787/health >/dev/null && echo "dev server up" && exit 0; sleep 1; done
echo "dev server failed"; tail -40 /tmp/support-agent-dev.log; exit 1
