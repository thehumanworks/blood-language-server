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

The server works without Blood or Bloodier. To enable an external tool, pass its package to the module. This example assumes your package set already provides `blood` and `bloodier`. Either line can be omitted.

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

`nix flake check` also checks Nix formatting, evaluates Home Manager and, on Linux, NixOS configurations, and tests the generated wrappers. It does not activate these configurations.
