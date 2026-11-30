#!/usr/bin/env bash
# Builds one plugin, publishes it as a GitHub release, and adds the version to manifest.json
# so Jellyfin servers that have this repository added can install or update to it.
#
#   ./release.sh TidyContinueWatching 1.0.1.0 "What changed"
#
# The first argument is the plugin's folder. It must hold Jellyfin.Plugin.<folder>.csproj and a
# Plugin.cs whose Guid matches the plugin's entry in manifest.json.
#
# Needs: dotnet SDK, gh (logged in), python3, zip. Run from a clean, committed working tree.
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "release.sh: $*" >&2; exit 1; }

plugin="${1:-}"
version="${2:-}"
changelog="${3:-}"
usage="usage: ./release.sh <plugin folder> <version like 1.2.0.0> \"<changelog>\""
[[ -n "$plugin" && -f "${plugin}/Jellyfin.Plugin.${plugin}.csproj" ]] || die "$usage (no ${plugin}/Jellyfin.Plugin.${plugin}.csproj)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$usage"
[[ -n "$changelog" ]] || die "give a changelog as the third argument"

guid="$(grep -oE 'Guid\.Parse\("[0-9a-fA-F-]+"\)' "${plugin}/Plugin.cs" | head -1 | grep -oE '[0-9a-fA-F-]{36}')"
[[ -n "$guid" ]] || die "could not find the plugin Guid in ${plugin}/Plugin.cs"

# The Jellyfin version the plugin is built against; a server older than this won't offer the release.
jellyfin_version="${JELLYFIN_VERSION:-12.4.0}"
target_abi="${jellyfin_version}.0"

dll="Jellyfin.Plugin.${plugin}.dll"
slug="$(echo "$plugin" | sed -E 's/([a-z0-9])([A-Z])/\1-\2/g' | tr '[:upper:]' '[:lower:]')"
tag="${plugin}-v${version}"
zip_name="${slug}_${version}.zip"
dist="${plugin}/dist"

[[ -z "$(git status --porcelain)" ]] || die "commit or stash your changes first"
git rev-parse -q --verify "refs/tags/${tag}" >/dev/null && die "tag ${tag} already exists"
repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
gh release view "$tag" >/dev/null 2>&1 && die "release ${tag} already exists on GitHub"

dotnet build "${plugin}/Jellyfin.Plugin.${plugin}.csproj" -c Release \
  -p:PluginVersion="$version" -p:JellyfinVersion="$jellyfin_version" --nologo -v quiet

rm -rf "$dist" && mkdir "$dist"
cp "${plugin}/bin/Release/net10.0/${dll}" "$dist/"
timestamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# meta.json inside the zip (what the server reads at load) and the new entry in manifest.json
# (what the server reads from the repository) are generated together so they can't disagree.
GUID="$guid" VERSION="$version" CHANGELOG="$changelog" TARGET_ABI="$target_abi" TIMESTAMP="$timestamp" \
DLL="$dll" DIST="$dist" \
python3 - <<'PY'
import json, os, sys
e = os.environ
matches = [p for p in json.load(open("manifest.json")) if p["guid"].lower() == e["GUID"].lower()]
if not matches:
    sys.exit(f"release.sh: no plugin with guid {e['GUID']} in manifest.json; add its entry first")
pkg = matches[0]
meta = {
    "category": pkg["category"], "changelog": e["CHANGELOG"], "description": pkg["description"],
    "guid": pkg["guid"], "name": pkg["name"], "overview": pkg["overview"], "owner": pkg["owner"],
    "targetAbi": e["TARGET_ABI"], "timestamp": e["TIMESTAMP"], "version": e["VERSION"],
    "status": "Active", "autoUpdate": True, "assemblies": [e["DLL"]],
}
json.dump(meta, open(os.path.join(e["DIST"], "meta.json"), "w"), indent=2)
PY

(cd "$dist" && zip -q -X "$zip_name" "$dll" meta.json)
checksum="$(md5 -q "${dist}/${zip_name}" 2>/dev/null || md5sum "${dist}/${zip_name}" | cut -d' ' -f1)"

GUID="$guid" VERSION="$version" CHANGELOG="$changelog" TARGET_ABI="$target_abi" TIMESTAMP="$timestamp" \
CHECKSUM="$checksum" SOURCE_URL="https://github.com/${repo}/releases/download/${tag}/${zip_name}" \
python3 - <<'PY'
import json, os
e = os.environ
manifest = json.load(open("manifest.json"))
pkg = next(p for p in manifest if p["guid"].lower() == e["GUID"].lower())
versions = pkg["versions"]
assert all(v["version"] != e["VERSION"] for v in versions), "version already in manifest.json"
# Newest first.
versions.insert(0, {
    "version": e["VERSION"], "changelog": e["CHANGELOG"], "targetAbi": e["TARGET_ABI"],
    "sourceUrl": e["SOURCE_URL"], "checksum": e["CHECKSUM"], "timestamp": e["TIMESTAMP"],
})
with open("manifest.json", "w") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
PY

# Upload the zip first (tagging the commit it was built from), then publish the manifest that points at it.
git push -q origin HEAD
gh release create "$tag" "${dist}/${zip_name}" --target "$(git rev-parse HEAD)" \
  --title "$(python3 -c 'import json,sys; print(next(p["name"] for p in json.load(open("manifest.json")) if p["guid"].lower()==sys.argv[1].lower()))' "$guid") ${version}" \
  --notes "$changelog"
git add manifest.json
git commit -q -m "Release ${plugin} ${version}"
git push -q origin HEAD

echo
echo "Released ${plugin} ${version} (md5 ${checksum})."
echo "Jellyfin picks it up from the catalog, or on its next 'Update Plugins' run; restart Jellyfin to load it."
