{ pkgs }:
let
  inherit (pkgs) lib stdenv;
  platform = stdenv.hostPlatform;
in
pkgs.mkShellNoCC (
  {
    packages = with pkgs; [
      gitMinimal
      nodejs_24
      nixfmt
      python3
      uv
    ];
  }
  // lib.optionalAttrs platform.isLinux {
    # Run the locked Biome CLI without patching node_modules on NixOS.
    BIOME_BINARY = pkgs.writeShellScript "biome" ''
      exec ${stdenv.cc.bintools.dynamicLinker} "$PWD/node_modules/@biomejs/cli-linux-${platform.node.arch}/biome" "$@"
    '';
    # Biome loads libgcc_s and the locked Z3 wheel loads libstdc++.
    LD_LIBRARY_PATH = lib.makeLibraryPath [ stdenv.cc.cc ];
  }
)
