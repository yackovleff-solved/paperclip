#!/usr/bin/env bash
set -euo pipefail

# Root-operated, reversible containment for the six metadata-verified backups
# named in the SOL-23020 incident report. This script never reads file content.

readonly SOURCE_DIR="/home/egor/Solved"
readonly QUARANTINE_DIR="${SOL23020_QUARANTINE_DIR:-/root/sol-23020-quarantine}"
readonly -a BACKUPS=(
  "config.env.bak-doppler-20260819-040744"
  "config.env.bak-export-strip-20260812-014639"
  "config.env.bak-sol18716"
  "config.env.bak-sol3366-20260819-181323"
  "config.env.bak.20260518-225255"
  "config.env.bak.20260718-132717"
)

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

require_root() {
  [[ ${EUID} -eq 0 ]] || die "run as root through the approved operator procedure"
}

require_plain_directory() {
  local path=$1
  [[ ! -L ${path} ]] || die "directory is a symlink: ${path}"
  [[ -d ${path} ]] || die "directory does not exist: ${path}"
}

require_regular_nonsymlink() {
  local path=$1
  [[ ! -L ${path} ]] || die "refusing symlink: ${path}"
  [[ -f ${path} ]] || die "not a regular file: ${path}"
  [[ $(realpath -e -- "${path}") == "${path}" ]] || die "non-canonical source: ${path}"
}

require_absent() {
  local path=$1
  [[ ! -e ${path} && ! -L ${path} ]] || die "collision at: ${path}"
}

verify_quarantine_directory() {
  require_plain_directory "${QUARANTINE_DIR}"
  [[ $(stat -c '%u:%g:%a' -- "${QUARANTINE_DIR}") == "0:0:700" ]] \
    || die "quarantine must be root:root mode 0700: ${QUARANTINE_DIR}"
}

metadata_line() {
  local source=$1 destination=$2
  # Paths, ownership, mode, size, mtime, inode, and device only. No content or hash.
  stat -c "source=${source} destination=${destination} uid=%u gid=%g mode=%a size=%s mtime=%Y inode=%i device=%d" -- "${source}"
}

preflight_quarantine() {
  require_plain_directory "${SOURCE_DIR}"
  [[ ! -L ${QUARANTINE_DIR} ]] || die "quarantine path is a symlink: ${QUARANTINE_DIR}"
  install -d -o root -g root -m 0700 -- "${QUARANTINE_DIR}"
  verify_quarantine_directory

  local source destination source_device
  local quarantine_device
  quarantine_device=$(stat -c '%d' -- "${QUARANTINE_DIR}")
  for name in "${BACKUPS[@]}"; do
    source="${SOURCE_DIR}/${name}"
    destination="${QUARANTINE_DIR}/${name}"
    require_regular_nonsymlink "${source}"
    require_absent "${destination}"
    source_device=$(stat -c '%d' -- "${source}")
    [[ ${source_device} == "${quarantine_device}" ]] \
      || die "source and quarantine must share a filesystem for atomic rename: ${source}"
  done
}

inventory() {
  require_plain_directory "${SOURCE_DIR}"
  local source
  for name in "${BACKUPS[@]}"; do
    source="${SOURCE_DIR}/${name}"
    require_regular_nonsymlink "${source}"
    metadata_line "${source}" "${QUARANTINE_DIR}/${name}"
  done
}

quarantine() {
  preflight_quarantine
  local manifest
  manifest="${QUARANTINE_DIR}/manifest-$(date -u +%Y%m%dT%H%M%SZ)-$$.txt"
  require_absent "${manifest}"
  umask 077
  inventory >"${manifest}"
  chown root:root "${manifest}"
  chmod 0600 "${manifest}"

  local -a moved=()
  local committed=0
  rollback_partial() {
    (( committed == 0 )) || return 0
    local name
    for (( index=${#moved[@]}-1; index>=0; index-- )); do
      name=${moved[index]}
      if [[ -f ${QUARANTINE_DIR}/${name} && ! -e ${SOURCE_DIR}/${name} ]]; then
        mv -- "${QUARANTINE_DIR}/${name}" "${SOURCE_DIR}/${name}" || true
      fi
    done
  }
  trap rollback_partial EXIT INT TERM

  local source destination
  for name in "${BACKUPS[@]}"; do
    source="${SOURCE_DIR}/${name}"
    destination="${QUARANTINE_DIR}/${name}"
    mv --no-target-directory -- "${source}" "${destination}"
    [[ ! -e ${source} && ! -L ${source} ]] || die "source remained after rename: ${source}"
    require_regular_nonsymlink "${destination}"
    moved+=("${name}")
  done
  committed=1
  trap - EXIT INT TERM
  printf 'quarantined=%d manifest=%s\n' "${#BACKUPS[@]}" "${manifest}"
}

rollback() {
  require_plain_directory "${SOURCE_DIR}"
  verify_quarantine_directory
  local source destination source_device quarantine_device
  quarantine_device=$(stat -c '%d' -- "${QUARANTINE_DIR}")
  for name in "${BACKUPS[@]}"; do
    source="${SOURCE_DIR}/${name}"
    destination="${QUARANTINE_DIR}/${name}"
    require_absent "${source}"
    require_regular_nonsymlink "${destination}"
    source_device=$(stat -c '%d' -- "${SOURCE_DIR}")
    [[ ${source_device} == "${quarantine_device}" ]] \
      || die "source and quarantine must share a filesystem for atomic rollback"
  done
  for name in "${BACKUPS[@]}"; do
    mv --no-target-directory -- "${QUARANTINE_DIR}/${name}" "${SOURCE_DIR}/${name}"
  done
  printf 'restored=%d retained_manifests=%s/manifest-*\n' "${#BACKUPS[@]}" "${QUARANTINE_DIR}"
}

usage() {
  printf 'usage: %s inventory|quarantine|rollback\n' "$0" >&2
  exit 2
}

require_root
case ${1:-} in
  inventory) inventory ;;
  quarantine) quarantine ;;
  rollback) rollback ;;
  *) usage ;;
esac
