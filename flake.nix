{
  description = "Language server and analysis tools for Blood";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
    }:
    let
      inherit (nixpkgs) lib;
      eachSystem = lib.genAttrs (import ./nix/systems.nix);
      withDefault = value: {
        default = value;
        blood-language-server = value;
      };
    in
    {
      packages = eachSystem (
        system: withDefault (nixpkgs.legacyPackages.${system}.callPackage ./nix/package.nix { })
      );

      apps = eachSystem (
        system:
        let
          server = self.packages.${system}.default;
        in
        withDefault {
          type = "app";
          program = lib.getExe server;
          meta.description = server.meta.description;
        }
      );

      overlays.default = final: _: {
        blood-language-server = final.callPackage ./nix/package.nix { };
      };

      nixosModules = withDefault (import ./nix/nixos.nix);
      homeModules = withDefault (import ./nix/home-manager.nix);
      homeManagerModules = self.homeModules;

      devShells = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.python3
              pkgs.nixfmt
            ];
          };
        }
      );

      formatter = eachSystem (system: nixpkgs.legacyPackages.${system}.nixfmt);

      checks = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          package = self.packages.${system}.default;
          format = pkgs.runCommand "blood-language-server-nixfmt" { } ''
            ${lib.getExe pkgs.nixfmt} --check ${./flake.nix} ${./default.nix} ${./nix}/*.nix
            touch "$out"
          '';
        }
        // import ./nix/checks.nix {
          inherit
            self
            pkgs
            nixpkgs
            home-manager
            system
            ;
        }
      );
    };
}
