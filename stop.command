#!/bin/zsh
# Double-click in Finder (or run ./stop.command): stops the running ngauto service.
cd "${0:A:h}" || exit 1
PIDS=($(lsof -nP -tiTCP:8787 -sTCP:LISTEN 2>/dev/null))

if (( ${#PIDS} == 0 )); then
  echo "ngauto is not running."
  exit 0
fi

for PID in $PIDS; do
  CMD="$(ps -o command= -p $PID)"
  if [[ "$CMD" != *index.js* ]]; then
    echo "Port 8787 is used by something else (pid $PID: $CMD) - not stopping it."
    continue
  fi
  echo "Stopping ngauto (pid $PID)..."
  kill -TERM $PID   # graceful: service logs service.stopped and marks running jobs INTERRUPTED
  for _ in {1..15}; do kill -0 $PID 2>/dev/null || break; sleep 1; done
  if kill -0 $PID 2>/dev/null; then echo "Still running - forcing stop."; kill -KILL $PID; fi
  echo "ngauto stopped."
done
