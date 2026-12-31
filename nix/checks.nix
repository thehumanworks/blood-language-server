{
  self,
  pkgs,
  nixpkgs,
  home-manager,
  system,
}:
let
  inherit (pkgs) lib;
  name = "blood-language-server";
  server = self.packages.${system}.default;
  # Record the exact argv of a package override, including spaces.
  probe = pkgs.writeShellScriptBin name ''
    printf '<%s>\n' "$@"
  '';
  bloodPackage = pkgs.writeShellScriptBin "blood" "exit 1";
  bloodierPackage = pkgs.writeShellScriptBin "bloodier" "exit 1";

  check =
    target: packagesFor:
    let
      installed = settings: lib.filter (pkg: lib.getName pkg == name) (packagesFor settings);
      command =
        settings:
        let
          packages = installed (settings // { enable = true; });
        in
        assert builtins.length packages == 1;
        lib.getExe' (builtins.head packages) name;
      wrapped = command { inherit bloodierPackage; };
      instrumented = command {
        package = probe;
        inherit bloodPackage bloodierPackage;
      };
    in
    assert installed { } == [ ];
    assert installed { enable = true; } == [ server ];
    assert
      installed {
        enable = true;
        package = probe;
      } == [ probe ];
    pkgs.runCommand "${name}-${target}-module" { } ''
      test "$(${wrapped} --version)" = '${server.version}'
      ${wrapped} --help | grep -q -- --stdio
      status=0
      ${wrapped} --stdio --bloodier relative >stdout 2>stderr || status=$?
      test "$status" = 2
      test ! -s stdout
      grep -q "absolute executable path" stderr

      # A configured formatter must also be visible to LSP clients.
      frame() { printf 'Content-Length: %s\r\n\r\n%s' "''${#1}" "$1"; }
      {
        frame '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}'
        frame '{"jsonrpc":"2.0","method":"initialized","params":{}}'
        frame '{"jsonrpc":"2.0","id":2,"method":"shutdown"}'
        frame '{"jsonrpc":"2.0","method":"exit"}'
      } | ${wrapped} --stdio >reply
      grep -q '"documentFormattingProvider":true' reply

      ${instrumented} --stdio --blood "/path with spaces" >actual
      cat >expected <<'ARGS'
      <--blood=${bloodPackage}/bin/blood>
      <--bloodier=${bloodierPackage}/bin/bloodier>
      <--stdio>
      <--blood>
      </path with spaces>
      ARGS
      diff -u expected actual
      touch "$out"
    '';
in
{
  home-manager = check "home-manager" (
    settings:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        # Different users of the module can import either alias.
        { imports = [ self.homeModules.default ]; }
        { imports = [ self.homeManagerModules.blood-language-server ]; }
        {
          home.username = "tester";
          home.homeDirectory = if pkgs.stdenv.hostPlatform.isDarwin then "/Users/tester" else "/home/tester";
          home.stateVersion = "26.05";
          programs.blood-language-server = settings;
        }
      ];
    }).config.home.packages
  );
}
// lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  nixos = check "nixos" (
    settings:
    (nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        { imports = [ self.nixosModules.default ]; }
        { imports = [ self.nixosModules.blood-language-server ]; }
        {
          nixpkgs.pkgs = pkgs;
          system.stateVersion = "26.05";
          programs.blood-language-server = settings;
        }
      ];
    }).config.environment.systemPackages
  );
}
