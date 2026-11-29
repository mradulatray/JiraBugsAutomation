#!/bin/zsh
# Double-click in Finder (or run ./start.command): starts ngauto if needed and opens the dashboard.
# Keep this window open while you work - closing it (or Ctrl+C) stops the service.
cd "${0:A:h}" || exit 1
URL="http://127.0.0.1:8787/"
NODE="$(command -v node || echo /usr/local/bin/node)"

if curl -s -o /dev/null --max-time 2 "$URL"; then
  echo "ngauto is already running - opening $URL"
  open "$URL"
  exit 0
fi

echo "Starting ngauto (Jira polling + dashboard)..."
"$NODE" --disable-warning=ExperimentalWarning index.js &
PID=$!
trap 'echo; echo "Stopping ngauto..."; kill $PID 2>/dev/null; wait $PID 2>/dev/null; exit 0' INT TERM HUP

for _ in {1..30}; do
  curl -s -o /dev/null --max-time 1 "$URL" && break
  kill -0 $PID 2>/dev/null || { echo "ngauto failed to start - see logs/ngauto.log"; read -r "?Press Enter to close"; exit 1; }
  sleep 1
done

echo "Dashboard: $URL   (Ctrl+C or close this window to stop)"
open "$URL"
wait $PID
