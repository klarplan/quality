#!/usr/bin/env bash
# deploy.sh — Einstieg der Deploy-Bibliothek, Profil «Verzeichnis».
# Läuft auf dem Deploy-Runner oder im Notweg lokal. Ein Repo ruft das Skript
# über sein dünnes bin/deploy auf. Doku: deploy/README.md im quality-Paket.
#
#   deploy.sh check    <staging|production>
#   deploy.sh deploy   <staging|production> [--dry-run]
#   deploy.sh rollback <staging|production> [<release-id>] [--with-db]
#   deploy.sh status   <staging|production>
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

DEPLOY_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
QUALITY_ROOT="$(cd "$DEPLOY_LIB/../.." && pwd)"
export DEPLOY_LIB QUALITY_ROOT

# shellcheck source=remote.sh
. "$DEPLOY_LIB/remote.sh"
# shellcheck source=lib.sh
. "$DEPLOY_LIB/lib.sh"

main "$@"
