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
  version = "0.0.30";
  releases = {
    x86_64-linux = {
      platform = "linux-x86_64";
      hash = "sha256-Y0cJpd89zqC2kirW1IxCbP6SmH8UV8ShPmeKtJFc8as=";
    };
    aarch64-linux = {
      platform = "linux-arm64";
      hash = "sha256-23VckSod5UFSuhy3vrzAz3JmNWQW308p5lDfO66Wo4c=";
    };
    aarch64-darwin = {
      platform = "macos-arm64";
      hash = "sha256-MC6PocfN8Vgihw+MRXfrf9H0eW8Gvu26b1RfKsVQB+0=";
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
