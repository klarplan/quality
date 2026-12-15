#!/usr/bin/env bash
# ziel.sh — gemeinsame Ziel-Seite beider Profile der Deploy-Bibliothek.
# Die Datei definiert nur Funktionen und Werte. remote.sh jedes Profils lädt sie
# per source. push_tools kopiert sie mit remote.sh ins Lauf-Verzeichnis auf dem Ziel.
# Erwartet: STATE, BASIS, UMGEBUNG (aus umgebung_setzen des Profils).

# Eine Sperre gilt als verwaist, wenn sie älter als SPERRE_MAX Sekunden ist.
SPERRE_MAX=7200

# ---------- Ausgabe ----------
step() { printf '==> %s\n' "$*"; }

log() { printf '    %s\n' "$*"; }

ok() { printf '    ok: %s\n' "$*"; }

warn() { printf '    WARNUNG: %s\n' "$*" >&2; }

die() {
  printf '    FEHLER: %s\n' "$*" >&2
  exit 1
}

# ---------- Hilfen ----------
# hook_bash <befehl> — führt einen Befehl aus der Konfiguration in einer frischen bash aus.
# --norc --noprofile: Unter sshd liest bash -c sonst ~/.bashrc und /etc/bash.bashrc.
# Mit -u bricht dort Ubuntus Zeile `[ -z "$PS1" ] && return` (lightsail-box, 30.11.2026).
# env -u BASH_ENV: bash liest BASH_ENV auch mit --norc.
hook_bash() {
  env -u BASH_ENV bash --norc --noprofile -euo pipefail -c "$1"
}

# hook <name> <verzeichnis> — führt den Befehl aus dem Schlüssel <name> im Verzeichnis aus.
# Leer = nichts zu tun.
# Der Befehl sieht DEPLOY_BASIS, DEPLOY_UMGEBUNG, DEPLOY_RELEASE und DEPLOY_REF.
hook() {
  local name="$1" dir="$2" cmd="${!1:-}"
  [ -n "$cmd" ] || return 0
  # stderr: stdout gehört dem Befehl, beim Dump ist es der Inhalt des Backups.
  log "$name: $cmd" >&2
  (cd "$dir" && DEPLOY_BASIS="$BASIS" DEPLOY_UMGEBUNG="$UMGEBUNG" DEPLOY_RELEASE="${DEPLOY_RELEASE:-}" DEPLOY_REF="${DEPLOY_REF:-}" \
    hook_bash "$cmd")
}

# id_gueltig <id> — Exit 0, wenn <id> die Form hat, die der Deploy selbst vergibt.
id_gueltig() {
  [[ "$1" =~ ^[0-9]{8}-[0-9]{6}-([0-9a-f]{7}|vorher)$ ]]
}

# release_id_pruefen <id> — nur IDs, die der Deploy selbst vergibt.
release_id_pruefen() {
  id_gueltig "$1" ||
    die "Release-ID '$1' hat nicht die Form JJJJMMTT-hhmmss-<sha7>"
}

# dump_inhaltsende — letzte Inhaltszeile des Dumps nach stdout. Liest Klartext von stdin.
# Übersprungen am Ende: Leerzeilen, die Zeile «--» und «\unrestrict <schlüssel>».
# pg_dump ab 16.10 schreibt nach der Marke «--», eine Leerzeile, \unrestrict und
# eine Leerzeile (Befund adboard 30.11.2026, pg_dump 16.14).
dump_inhaltsende() {
  awk '
    /^[[:space:]]*$/ || $0 == "--" || /^\\unrestrict / { next }
    { z = $0 }
    END { print z }
  '
}

# dump_schreiben <verzeichnis> <ordner> — DB_DUMP_CMD läuft in <verzeichnis> und
# schreibt nach <ordner>/db.sql.gz. Die Prüfung entpackt den Dump nicht ein zweites Mal:
# tee gibt den Strom über eine Named Pipe an tail, das die letzten 20 Zeilen behält.
# gzip bekommt die Bytes unverändert. Eine Prozess-Substitution ginge nicht, denn
# bash 3.2 kann nicht auf sie warten.
# Grün nur bei Exit 0 von Dump, tee, gzip und tail und mit DB_DUMP_ENDE in der letzten
# Inhaltszeile. Sonst entfernt die Funktion <ordner> und bricht ab.
dump_schreiben() {
  local quelle="$1" dir="$2" ende="${DB_DUMP_ENDE:-Dump completed}"
  local fifo="$2/.ende.fifo" rest="$2/.ende" tpid ok=1 zeile
  rm -f "$fifo" "$rest"
  mkfifo -m 600 "$fifo" || die "Named Pipe in $dir nicht angelegt"
  # Die Pipe als Pfad, nicht auf stdin: tail aus uutils (Ubuntu ab 25.10) öffnet eine
  # Named Pipe auf stdin ein zweites Mal. Hat tee da schon geschlossen, wartet tail ewig.
  tail -n 20 -- "$fifo" >"$rest" &
  tpid=$!
  hook DB_DUMP_CMD "$quelle" | tee "$fifo" | gzip >"$dir/db.sql.gz" || ok=0
  # Öffnete tee die Pipe nie, wartet tail sonst ewig.
  if [ "$ok" != 1 ]; then kill "$tpid" 2>/dev/null || true; fi
  wait "$tpid" || ok=0
  rm -f "$fifo"
  if [ "$ok" != 1 ]; then
    rm -rf "${dir:?}"
    die "DB-Dump fehlgeschlagen"
  fi
  zeile="$(dump_inhaltsende <"$rest")"
  rm -f "$rest"
  if [[ "$zeile" != *"$ende"* ]]; then
    rm -rf "${dir:?}"
    die "DB-Dump unvollständig: letzte Inhaltszeile ohne '$ende': '$(printf '%s' "$zeile" | cut -c 1-120)'"
  fi
}

# all_but_newest <keep> <name…> — alle ausser den <keep> neuesten (Namen beginnen
# mit dem Zeitstempel). Ohne `head -n -N`, das nur GNU kennt.
# Ein Name ohne gültige Release-ID sortiert nicht nach Zeit. Die Funktion zählt
# ihn nicht und gibt ihn nie aus. Er kann der einzige Stand vor dem ersten Deploy sein.
all_but_newest() {
  local keep="$1"
  shift
  local -a sorted=()
  local p n
  for p in "$@"; do
    id_gueltig "$p" || warn "$p hat keine gültige Release-ID. Aufräumen lässt es liegen."
  done
  while IFS= read -r p; do id_gueltig "$p" && sorted+=("$p"); done < <(printf '%s\n' "$@" | sort)
  n=$((${#sorted[@]} - keep))
  [ "$n" -gt 0 ] || return 0
  printf '%s\n' "${sorted[@]:0:$n}"
}

# geschuetzt <funktion> <args…> — Ein Abbruch der SSH-Verbindung (Neustart des
# Runners) darf das Ziel nicht halb umgeschaltet lassen. HUP und PIPE sind darum
# aus, und die Ausgabe geht zuerst in eine Logdatei auf dem Ziel.
# In der Subshell gilt set -e wieder: Jeder Fehler bricht den Kern ab.
geschuetzt() {
  local logdatei rc
  mkdir -p "$STATE/log"
  logdatei="$STATE/log/$(date +%Y%m%d-%H%M%S)-$1.log"
  trap '' HUP PIPE
  set +e
  (
    set -e
    "$@"
  ) >>"$logdatei" 2>&1
  rc=$?
  set -e
  cat "$logdatei" 2>/dev/null || true
  if [ "$rc" != 0 ]; then
    grep -E 'FEHLER|WARNUNG' "$logdatei" >&2 2>/dev/null || printf '    FEHLER: Abbruch mit Code %s, siehe %s\n' "$rc" "$logdatei" >&2
  fi
  return "$rc"
}

# fremde_sperre — Exit 0, wenn ein anderer Lauf die Sperre hält.
fremde_sperre() {
  [ -d "$STATE/lock" ] || return 1
  [ "$(sed -n 's/^id=//p' "$STATE/lock/info" 2>/dev/null || true)" != "${LAUF_ID:-}" ]
}

cmd_sperren() {
  local lauf="${1:-}" brechen="${2:-}" seit jetzt
  mkdir -p "$STATE"
  if ! mkdir "$STATE/lock" 2>/dev/null; then
    seit="$(sed -n 's/^seit=//p' "$STATE/lock/info" 2>/dev/null || true)"
    jetzt="$(date +%s)"
    if [ "$brechen" = 1 ]; then
      warn "Sperre von $(sed -n 's/^lauf=//p' "$STATE/lock/info" 2>/dev/null || echo unbekannt) gebrochen (DEPLOY_SPERRE_BRECHEN)"
    elif [ -n "$seit" ] && [ $((jetzt - seit)) -gt "$SPERRE_MAX" ]; then
      warn "verwaiste Sperre von $(sed -n 's/^lauf=//p' "$STATE/lock/info") übernommen"
    else
      die "Sperre $STATE/lock: Ein anderer Lauf ist aktiv ($(sed -n 's/^lauf=//p' "$STATE/lock/info" 2>/dev/null || echo unbekannt)). Nach $((SPERRE_MAX / 3600)) Stunden gilt sie als verwaist. Läuft sicher kein Lauf mehr: DEPLOY_SPERRE_BRECHEN=1."
    fi
  fi
  printf 'seit=%s\nlauf=%s\nid=%s\n' "$(date +%s)" "$lauf" "${LAUF_ID:-}" >"$STATE/lock/info"
}

# freigeben — löst nur die eigene Sperre.
cmd_freigeben() {
  if [ -d "$STATE/lock" ] && ! fremde_sperre; then rm -rf "$STATE/lock"; fi
}

# werkzeug_weg — entfernt das Werkzeug-Verzeichnis dieses Laufs.
# Bash hält remote.sh offen, solange es das Skript ausführt. Auf NFS (Hostpoint)
# bleibt von der offenen Datei eine .nfs…-Datei liegen, und rm meldet «Directory
# not empty». exec ersetzt die Shell durch rm und schliesst dabei das Skript.
# Darum steht werkzeug_weg immer als letzter Befehl eines Aufrufs.
cmd_werkzeug_weg() {
  case "$HIER" in "$STATE"/lauf/*) exec rm -rf "${HIER:?}" ;; esac
}
