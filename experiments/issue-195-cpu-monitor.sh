#!/bin/sh
# Finite Docker fixture: two busy windows, separated by a quiet window.
set -eu
fixture_dir=$(mktemp -d)
trap 'rm -rf "$fixture_dir"' EXIT
mkdir "$fixture_dir/bin"
export START_CPU_FIXTURE="$fixture_dir" START_DOCKER_BIN="$fixture_dir/bin/docker"
export START_APP_FOLDER="$fixture_dir/unused-store" START_DISABLE_TRACKING=true
cat > "$START_DOCKER_BIN" <<'DOCKER'
#!/bin/sh
set -eu
step_file="$START_CPU_FIXTURE/step"
# Optional reproduction of slow process launches on hosted macOS (#305).
if [ "${START_CPU_FIXTURE_SLOW:-}" = 1 ]; then sleep 0.1; fi
# Advance the workload on actual transitions. A fixed 36 ticks launched at
# least 144 Docker processes even when three full windows finished early.
updates=0
if [ -f "$START_CPU_FIXTURE/updates" ]; then
  while read -r cpus; do
    updates=$((updates + 1))
    limit=$cpus
  done < "$START_CPU_FIXTURE/updates"
fi
case "$1" in
  inspect)
    if [ "$3" = '{{json .HostConfig}}' ]; then
      if [ "$updates" -gt 0 ]; then
        printf '{"NanoCpus":%s000000000}\n' "$limit"
      else
        echo '{}'
      fi
      exit 0
    fi
    if [ "$updates" -ge 3 ]; then echo false; exit 0; fi
    step=0
    if [ -f "$step_file" ]; then read -r step < "$step_file"; fi
    step=$((step + 1))
    echo "$step" > "$step_file"
    if [ "$step" -gt 36 ]; then echo false; else echo true; fi;;
  info) echo '{"NCPU":6,"MemTotal":1073741824}';;
  stats)
    # Passing a possibly missing container name would break this request.
    [ "$#" -eq 4 ]
    if [ "$updates" -eq 1 ]; then cpu=20.00; else cpu=600.00; fi
    echo '{"Name":"unrelated","CPUPerc":"900.00%"}'
    printf '{"Name":"cpu-task","CPUPerc":"%s%%"}\n' "$cpu";;
  update)
    [ "$4" = cpu-task ]
    [ "$3" != 0 ]
    printf '%s\n' "$3" >> "$START_CPU_FIXTURE/updates";;
  *) exit 1;;
esac
DOCKER
chmod +x "$START_DOCKER_BIN"
"$@"
# Untracked CPU monitoring must not create or write an execution store.
[ ! -e "$START_APP_FOLDER" ]
[ "$(wc -l < "$fixture_dir/updates" | tr -d ' ')" -eq 3 ]
[ "$(sed -n '1p' "$fixture_dir/updates")" = 2 ]
[ "$(sed -n '2p' "$fixture_dir/updates")" = 6 ]
[ "$(sed -n '3p' "$fixture_dir/updates")" = 2 ]
cat "$fixture_dir/step"
