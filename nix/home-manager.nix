{ lib, config, ... }:
let
  cfg = config.programs.blood-language-server;
in
{
  imports = [
    (import ./module.nix [
      "home"
      "packages"
    ])
  ];

  options.programs.blood-language-server.mcp = {
    enable = lib.mkEnableOption "a local Blood server in Home Manager's shared MCP configuration";
    root = lib.mkOption {
      type = lib.types.strMatching "/.+";
      example = "/home/developer/projects/example";
      description = "Absolute path of the trusted Blood project exposed to MCP clients.";
    };
    allowWrite = lib.mkEnableOption "reviewed formatting writes with Bloodier 0.2 or newer";
  };

  config = lib.mkIf cfg.mcp.enable {
    assertions = [
      {
        assertion = cfg.enable;
        message = "Enable programs.blood-language-server before registering its MCP tools.";
      }
      {
        assertion = !cfg.mcp.allowWrite || cfg.bloodierPackage != null;
        message = "Blood MCP writes require programs.blood-language-server.bloodierPackage.";
      }
    ];
    programs.mcp = {
      enable = true;
      servers.blood = {
        command = lib.getExe' cfg.finalPackage "blood-language-server";
        args = [
          "--mcp"
          "--root"
          cfg.mcp.root
        ]
        ++ lib.optional cfg.mcp.allowWrite "--allow-write";
      };
    };
  };
}
