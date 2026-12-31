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

  home =
    settings: clients:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        { imports = [ self.homeModules.default ]; }
        { imports = [ self.homeManagerModules.blood-language-server ]; }
        {
          home.username = "tester";
          home.homeDirectory = if pkgs.stdenv.hostPlatform.isDarwin then "/Users/tester" else "/home/tester";
          home.stateVersion = "26.05";
          programs = clients // {
            blood-language-server = settings;
          };
        }
      ];
    }).config;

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
  home-manager = check "home-manager" (settings: (home settings { }).home.packages);

  native-mcp =
    let
      client = home {
        enable = true;
        bloodPackage = self.packages.${system}.blood-compiler;
      } { };
      command = lib.getExe' client.programs.blood-language-server.finalPackage name;
    in
    pkgs.runCommand "blood-mcp-native-lint" { } ''
      export HOME="$TMPDIR/home"
      mkdir -p "$HOME" project
      cd project
      echo 'Package { name: "example", src: "." }' > package.blood
      echo 'pub fn f(x: bool) -> bool { let unused = 1u64; x }' > lib.blood
      ${pkgs.nodejs_24}/bin/node --input-type=module <<'JS'
      import {checkMcp} from "${../scripts/installed-mcp.mjs}";
      await checkMcp("${command}", process.cwd(), {HOME: process.env.HOME, PATH: ""}, "${server.version}", true);
      JS
      touch "$out"
    '';

  mcp =
    let
      root = "/work/Blood example";
      minimal = home { enable = true; } { };
      integrated =
        home
          {
            enable = true;
            inherit bloodierPackage;
            mcp = {
              enable = true;
              inherit root;
            };
          }
          {
            codex = {
              enable = true;
              package = null;
              enableMcpIntegration = true;
            };
          };
      configured = integrated.programs.mcp.servers.blood;
      writer = home {
        enable = true;
        inherit bloodierPackage;
        mcp = {
          enable = true;
          inherit root;
          allowWrite = true;
        };
      } { };
      args = [
        "--mcp"
        "--root"
        root
      ];
    in
    assert !(minimal.programs.mcp.servers ? blood);
    assert
      configured.command == lib.getExe' integrated.programs.blood-language-server.finalPackage name;
    assert configured.args == args;
    assert writer.programs.mcp.servers.blood.args == args ++ [ "--allow-write" ];
    pkgs.runCommand "blood-mcp-home-manager" { } ''
      config=${integrated.home.file.".codex/config.toml".source}
      ${pkgs.python3}/bin/python3 - "$config" <<'PY'
      import sys, tomllib
      with open(sys.argv[1], "rb") as config:
          server = tomllib.load(config)["mcp_servers"]["blood"]
      assert server["command"] == "${configured.command}"
      assert server["args"] == ${builtins.toJSON args}
      PY
      touch "$out"
    '';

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
