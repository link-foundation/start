#!/bin/sh
# A finite alternate-screen program shared by the PTY regressions.
columns=$(stty size) || exit 5
printf '\033[?1049h\033[?25l\033[2J\033[HInitial %s\n' "$columns"
trap 'printf "\033[?25h\033[?1049l"' EXIT
trap 'interrupted=1; printf "\033[3;1HResized %s" "$(stty size)"' WINCH
while :; do
  # A WINCH signal can interrupt a pending read in some POSIX shells.
  interrupted=0
  IFS= read -r line || { [ "$interrupted" -eq 1 ] && continue; break; }
  case $line in
    size) printf '\033[4;1HObserved %s' "$(stty size)" ;;
    quit) printf '\033[6;1H\033[32mFinal frame\033[0m'; exit 7 ;;
  esac
done
