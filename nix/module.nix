packagePath:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.blood-language-server;
  name = "blood-language-server";
  toolOption =
    description:
    lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      inherit description;
    };

  tools =
    lib.optionalAttrs (cfg.bloodPackage != null) {
      blood = lib.getExe' cfg.bloodPackage "blood";
    }
    // lib.optionalAttrs (cfg.bloodierPackage != null) {
      bloodier = lib.getExe' cfg.bloodierPackage "bloodier";
    };
  flags = lib.mapAttrsToList (tool: exe: "--${tool}=${exe}") tools;
  wrapped =
    pkgs.runCommand name
      {
        nativeBuildInputs = [ pkgs.makeWrapper ];
        meta.mainProgram = name;
      }
      ''
        for exe in ${lib.escapeShellArgs (lib.attrValues tools)}; do
          if ! test -x "$exe"; then
            echo "Expected an executable at $exe" >&2
            exit 1
          fi
        done
        makeWrapper ${lib.getExe' cfg.package name} "$out/bin/${name}" \
          ${lib.concatMapStringsSep " " (flag: "--add-flag ${lib.escapeShellArg flag}") flags}
      '';
in
{
  options.programs.blood-language-server = {
    enable = lib.mkEnableOption "the Blood language server";
    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./package.nix { }";
      description = "Package providing bin/blood-language-server.";
    };
    finalPackage = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      description = "The installed server with the configured absolute paths to companion tools.";
    };
    bloodPackage = toolOption ''
      Blood 0.0.28 package providing bin/blood for native diagnostics.
      Only set this for trusted projects.
    '';
    bloodierPackage = toolOption ''
      Bloodier package providing bin/bloodier for document formatting.
      Only set this for trusted projects.
    '';
  };

  config = lib.mkIf cfg.enable (
    lib.setAttrByPath packagePath [ cfg.finalPackage ]
    // {
      programs.blood-language-server.finalPackage = if tools == { } then cfg.package else wrapped;
    }
  );
}
