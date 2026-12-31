# Optional upstream release for native diagnostics and lint. Keep its
# standard library, share directory and notices next to the executable.
{
  fetchurl,
  lib,
  patchelf,
  runCommand,
  stdenv,
}:
let
  version = "0.0.28";
  releases = {
    x86_64-linux = {
      platform = "linux-x86_64";
      hash = "sha256-ZyL0jsBAcBdZXAU5aCB3EyOFYHcQ8WV+N2aISmSDNls=";
    };
    aarch64-linux = {
      platform = "linux-arm64";
      hash = "sha256-ZXYQ82osCwQUimUfLxMI9Y7zBOEfKZGkt+CtIgfbG84=";
    };
    aarch64-darwin = {
      platform = "macos-arm64";
      hash = "sha256-ZwN/SxPW6OrP2fMg2sKgL59v45MmO+0G0CuigdstnuE=";
    };
  };
  asset = releases.${stdenv.hostPlatform.system};
  archive = fetchurl {
    url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-${asset.platform}.tar.gz";
    inherit (asset) hash;
  };
in
runCommand "blood-${version}"
  {
    inherit version;
    pname = "blood";
    meta = {
      description = "Upstream Blood compiler for the language server and MCP lint";
      homepage = "https://github.com/anomalyco/blood";
      mainProgram = "blood";
      platforms = builtins.attrNames releases;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    };
  }
  ''
    mkdir -p "$out/bin"
    tar xzf ${archive} -C "$out"
    ${lib.optionalString stdenv.hostPlatform.isLinux ''
      for program in blood blood-dev; do
        ${patchelf}/bin/patchelf --set-interpreter ${stdenv.cc.bintools.dynamicLinker} "$out/$program"
      done
    ''}
    ln -s ../blood "$out/bin/blood"
    "$out/bin/blood" --version | grep -F 'blood ${version} '
  ''
