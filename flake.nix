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
        system:
        let
          inherit (nixpkgs.legacyPackages.${system}) callPackage;
        in
        withDefault (callPackage ./nix/package.nix { })
        // {
          blood-compiler = callPackage ./nix/compiler.nix { };
        }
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

      nixosModules = withDefault ./nix/nixos.nix;
      homeModules = withDefault ./nix/home-manager.nix;
      homeManagerModules = self.homeModules;

      devShells = eachSystem (system: {
        default = import ./nix/shell.nix { pkgs = nixpkgs.legacyPackages.${system}; };
      });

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
