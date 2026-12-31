# Using Nix

The flake supports `x86_64-linux`, `aarch64-linux` and `aarch64-darwin`. Its pinned Nixpkgs has dropped Intel macOS. On Intel Macs, use the [npm installation](../README.md#install-and-start).

With flakes enabled, try the command directly or build a local executable.

```sh
nix run github:thehumanworks/blood-language-server -- --version

# In a checkout
nix build
result/bin/blood-language-server --help
nix run . -- --version
```

The default package and app also have the name `blood-language-server`. Nix supplies Node.js 24 and the runtime dependencies. Configure your [editor](../README.md#editor-setup) to start `blood-language-server --stdio` from its PATH or use the absolute path to the built command.

## Home Manager and NixOS

Add an input to your existing flake and include `blood-lsp` in its `outputs` arguments.

```nix
inputs.blood-lsp.url = "github:thehumanworks/blood-language-server";
```

Choose one installation scope. For **Home Manager**, add these entries to the `modules` list of your `homeManagerConfiguration`.

```nix
modules = [
  blood-lsp.homeModules.default
  { programs.blood-language-server.enable = true; }
];
```

For **NixOS**, use the `modules` list of your `nixosSystem`.

```nix
modules = [
  blood-lsp.nixosModules.default
  { programs.blood-language-server.enable = true; }
];
```

Both modules are disabled by default. Enabling one installs the command and leaves editor configuration and server startup to you. No service runs in the background. Both modules use your configuration's `pkgs` and work without an overlay.

Each module has a `blood-language-server` alias alongside `default`. The compatibility alias `homeManagerModules` for `homeModules` can produce an unknown-output warning from `nix flake check`.

### Optional tools for trusted projects

The server works without Blood or Bloodier. To enable an external tool, pass its package to the module. This example assumes your package set already provides `blood` and `bloodier`. See [agent tools](#agent-tools) for explicit flake packages. Either line can be omitted.

```nix
{ pkgs, ... }:
{
  programs.blood-language-server = {
    enable = true;
    bloodPackage = pkgs.blood;        # Blood 0.0.28 with bin/blood
    bloodierPackage = pkgs.bloodier;  # bin/bloodier
  };
}
```

Both options default to `null`. The generated wrapper supplies absolute Nix store paths via `--blood` and `--bloodier`. The companion packages stay off your PATH unless you install them separately. The launcher forwards editor arguments unchanged. If an editor supplies the same flag, its value takes precedence.

**Every project opened with this wrapper gets the selected integrations.** On NixOS the command is available system-wide. If you also edit untrusted code, leave these options unset and pass absolute paths only from a [trusted editor configuration](../README.md#install-and-start).

### Package selection

Set `programs.blood-language-server.package` to override the server package. It must provide `bin/blood-language-server`. To use the flake's own pinned package in a module, for example, add this entry to your flake's `modules` list.

```nix
({ pkgs, ... }: {
  programs.blood-language-server.package =
    blood-lsp.packages.${pkgs.stdenv.hostPlatform.system}.default;
})
```

Alternatively, add `blood-lsp.overlays.default` to `nixpkgs.overlays` to expose `pkgs.blood-language-server`. Without flakes, run `nix-build` with a compatible `<nixpkgs>` or import `./nix/home-manager.nix` or `./nix/nixos.nix` from the checkout.

## Agent tools

The [MCP guide](mcp.md) covers the tool inputs, review workflow and trust boundary. The server's default package includes local diagnostics. For native lint or compiler-backed editor diagnostics, the flake also offers `blood-compiler`. It installs the [upstream Blood 0.0.28 binary release](https://github.com/anomalyco/blood/releases/tag/v0.0.28) and standard library for the selected system. Each download is hash-pinned. Linux uses the Nix store dynamic loader. Bloodier stays separately packaged.

### Try it without switching profiles

Run these commands from the trusted Blood project. The output links keep the executables available across Nix garbage collections. Pick a new directory if these link names are already in use.

```sh
tools="$HOME/.local/share/blood-agent"
mkdir -p "$tools"
nix build github:thehumanworks/blood-language-server --out-link "$tools/server"
nix build github:thehumanworks/blood-language-server#blood-compiler --out-link "$tools/compiler"
nix build github:thehumanworks/bloodier --out-link "$tools/formatter"
codex mcp add blood -- "$tools/server/bin/blood-language-server" --mcp --root "$PWD" \
  --blood "$tools/compiler/bin/blood" \
  --bloodier "$tools/formatter/bin/bloodier"
```

This registers the project for the active Codex configuration. Use `codex mcp remove blood` to unregister it. To reproduce a specific build, append `/<commit>` to each GitHub repository URL before the `#` if present. The server and compiler should come from the same revision.

### Home Manager

For a declarative setup, add `inputs.bloodier.url = "github:thehumanworks/bloodier";` to your flake alongside `blood-lsp` and include `bloodier` in its `outputs` arguments. This example requires Home Manager with `programs.mcp` and Codex MCP integration. Choose your own absolute project path.

```nix
modules = [
  blood-lsp.homeModules.default
  ({ config, pkgs, ... }:
    let
      system = pkgs.stdenv.hostPlatform.system;
    in {
      programs.blood-language-server = {
        enable = true;
        bloodPackage = blood-lsp.packages.${system}.blood-compiler;
        bloodierPackage = bloodier.packages.${system}.default;
        mcp = {
          enable = true;
          root = config.home.homeDirectory + "/Projects/example";
          allowWrite = false;
        };
      };
      programs.codex = {
        enable = true;
        enableMcpIntegration = true;
      };
    })
];
```

The Home Manager module registers `programs.mcp.servers.blood` only when `mcp.enable` is true. This is a shared entry for clients that import Home Manager's MCP settings. Omit the Codex block if another client consumes those settings. Choose either Home Manager or the CLI to manage this entry. Setting `mcp.allowWrite = true` requires `bloodierPackage` and enables the guarded write operation for clients of this entry. Use Bloodier 0.2.0 or later.

### NixOS

The NixOS module installs the same command and can supply both companion packages. Register the command with the individual user's agent harness. In either module, `config.programs.blood-language-server.finalPackage` is the installed package including the optional tool paths. For a system wrapper configured with both tools, the complete read-only server command is `/run/current-system/sw/bin/blood-language-server --mcp --root /absolute/project`. Server registration and write access remain per-client choices.

## Development

```sh
nix develop
npm ci --ignore-scripts
npm run check
uv run --locked --script spec/coordinates.py
nix flake check
```

The development shell supplies Git, Node.js, npm, Python, uv and nixfmt. On Linux it runs the locked Biome CLI and Z3 wheel with Nix libraries. You can use an unmodified npm install on NixOS. The [contribution guide](../CONTRIBUTING.md) lists the other development checks.

Nix fetches the locked sources and tooling on first use. The package builds TypeScript offline using integrity hashes from `package-lock.json`, omitting the Biome linter and its platform binaries. It verifies the vendored parser, runs the server tests and exercises the installed command over stdio with an empty PATH. Tests requiring real companion tools skip in this isolated build.

`nix flake check` also checks Nix formatting, evaluates Home Manager and, on Linux, NixOS configurations, and tests the generated wrappers. It parses the generated Codex configuration and checks MCP lint through the pinned native compiler with an empty PATH. These tests do not activate any configuration.
