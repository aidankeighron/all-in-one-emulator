#!/bin/bash
# Starts the app on throw-away data. Prints the temp dir. Usage: start.sh  (kill with the printed PID)
T=$(mktemp -d); mkdir -p $T/roms/wii $T/roms/gamecube $T/roms/switch "$T/media/Movies" "$T/media/Series" $T/cfg $T/watch
for i in $(seq 1 30); do : > "$T/roms/wii/Wii Game $i.iso"; done
for g in "Metroid Prime" "Wind Waker"; do : > "$T/roms/gamecube/$g.iso"; done
for m in "Inception (2010)" "The Matrix (1999)" "Arrival (2016)" "Parasite (2019)"; do mkdir -p "$T/media/Movies/$m"; : > "$T/media/Movies/$m/$m.mkv"; done
mkdir -p "$T/media/Series/Severance/Season 1"; for e in 01 02 03; do : > "$T/media/Series/Severance/Season 1/Severance S01E$e.mkv"; done
PORT=${PORT:-3123} ROMS_DIR=$T/roms MEDIA_DIR=$T/media XDG_CONFIG_HOME=$T/cfg HOME=$T EMU_NO_DAEMON=1 node ui/server.js > $T/server.log 2>&1 &
echo "PID=$! DIR=$T"
