#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <mach-o-binary>" >&2
  exit 2
fi

binary="$1"

if [[ ! -f "${binary}" ]]; then
  echo "Binary not found: ${binary}" >&2
  exit 2
fi

output="$(otool -L "${binary}")"

checked=0
has_libsystem=0
disallowed_count=0
disallowed_list=""

while IFS= read -r line; do
  # Skip blank lines and otool section headers (e.g. "<path>:" or "<path> (architecture ...):")
  if [[ -z "${line}" ]] || [[ "${line}" != [[:space:]]* ]]; then
    continue
  fi

  # Trim leading whitespace and drop " (compatibility version ..., current version ...)"
  dep="${line#"${line%%[![:space:]]*}"}"
  dep="${dep%% (*}"
  if [[ -z "${dep}" ]]; then
    continue
  fi

  checked=$((checked + 1))
  if [[ "${dep}" == "/usr/lib/libSystem.B.dylib" ]]; then
    has_libsystem=1
  fi

  case "${dep}" in
    *"/../"*|*"/..")
      disallowed_count=$((disallowed_count + 1))
      disallowed_list="${disallowed_list}  - ${dep}"$'\n'
      ;;
    /System/Library/*|/usr/lib/*)
      ;;
    *)
      disallowed_count=$((disallowed_count + 1))
      disallowed_list="${disallowed_list}  - ${dep}"$'\n'
      ;;
  esac
done <<EOF
${output}
EOF

if [[ "${checked}" -eq 0 ]] || [[ "${has_libsystem}" -ne 1 ]]; then
  echo "Unexpected otool -L output for ${binary}: missing /usr/lib/libSystem.B.dylib" >&2
  exit 2
fi

if [[ "${disallowed_count}" -gt 0 ]]; then
  echo "Disallowed non-system macOS dynamic libraries in ${binary}:" >&2
  printf '%s' "${disallowed_list}" >&2
  exit 1
fi

echo "Verified ${checked} macOS system dynamic libraries for ${binary}"
