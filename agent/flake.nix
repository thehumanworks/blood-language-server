{
  description = "Blood MCP launcher with the native compiler and Bloodier";
  inputs = {
    server.url = "path:..";
    bloodier = {
      url = "github:thehumanworks/bloodier/d454a550e4404e42b5780ff7205046895934a166";
      inputs.nixpkgs.follows = "server/nixpkgs";
      inputs.home-manager.follows = "server/home-manager";
    };
  };
  outputs =
    {
      self,
      server,
      bloodier,
      ...
    }:
    let
      inherit (server.inputs) nixpkgs;
      inherit (nixpkgs) lib;
      eachSystem = lib.genAttrs (builtins.attrNames server.packages);
    in
    {
      packages = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          lsp = server.packages.${system}.default;
          blood = server.packages.${system}.blood-compiler;
          formatter = bloodier.packages.${system}.default;
          launcher = pkgs.writeShellScriptBin "blood-mcp" ''
            exec ${lib.getExe lsp} --mcp \
              --blood ${lib.getExe blood} \
              --bloodier ${lib.getExe formatter} "$@"
          '';
        in
        {
          default = pkgs.buildEnv {
            name = "blood-agent-${lsp.version}";
            paths = [
              launcher
              blood
              formatter
              lsp
            ];
            pathsToLink = [ "/bin" ];
            meta.mainProgram = "blood-mcp";
          };
        }
      );
      checks = eachSystem (system: {
        workflow = import "${server}/nix/native-check.nix" {
          pkgs = nixpkgs.legacyPackages.${system};
          command = lib.getExe self.packages.${system}.default;
          inherit (server.packages.${system}.default) version;
          mode = "agent";
        };
      });
      apps = eachSystem (system: {
        default = {
          type = "app";
          program = lib.getExe self.packages.${system}.default;
          meta.description = "Launch local Blood MCP tools for one trusted project";
        };
      });
    };
}
