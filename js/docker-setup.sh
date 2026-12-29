# Linux container entrypoint. Only the events directory is writable.
set -eu
control=$1 events=$2 seconds=$3
shift 3
clock() {
  read -r up rest < /proc/uptime
  whole=${up%.*}
  fraction=${up#*.}
  now=$((whole * 1000 + (1${fraction} - 100) * 10))
}
finish() {
  clock
  mkdir "$events/$1-$now"
  exit "$2"
}
# A retained container cannot consume the same decision on docker start.
mkdir "$events/once" || exit 125
trap 'finish cancelled 143' TERM HUP INT
clock
deadline=$((now + seconds * 1000))
epoch=$(date +%s)
mkdir "$events/ready-$now-$epoch"
while :; do
  clock
  [ "$now" -lt "$deadline" ] || finish expired 125
  if [ -f "$control/decision" ]; then
    read -r action < "$control/decision"
    [ "$action" = release ] || finish aborted 125
    mkdir "$events/released-$now"
    break
  fi
  sleep 0.1
done
# The new shell acknowledges entry, even when the workload exits immediately.
exec /bin/sh -ec '
  events=$1 deadline=$2
  shift 2
  read -r up rest < /proc/uptime
  now=$((${up%.*} * 1000 + (1${up#*.} - 100) * 10))
  if [ "$now" -ge "$deadline" ]; then
    mkdir "$events/expired-$now"
    exit 125
  fi
  mkdir "$events/started-$now"
  exec "$@"
' start-workload "$events" "$deadline" "$@"
