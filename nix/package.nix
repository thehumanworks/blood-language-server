{
  lib,
  buildNpmPackage,
  importNpmLock,
  nodejs_24,
}:
let
  manifest = lib.importJSON ../package.json;
  lock = lib.importJSON ../package-lock.json;
in
buildNpmPackage {
  pname = manifest.name;
  inherit (manifest) version;
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../package-lock.json
      ../tsconfig.json
      ../tsconfig.test.json
      ../src
      ../test
      ../scripts/grammar.mjs
      ../scripts/installed-mcp.mjs
      ./stdio.mjs
      ../vendor
      ../data
      ../examples
      ../docs
      (lib.fileset.fileFilter (file: !file.hasExt "pyc") ../spec)
      ../CONTRIBUTING.md
      ../NOTICE.md
      ../README.md
    ];
  };

  nodejs = nodejs_24;
  npmDeps = importNpmLock {
    # Biome and its platform-specific binaries are only used by the linter.
    package = manifest // {
      devDependencies = removeAttrs manifest.devDependencies [ "@biomejs/biome" ];
    };
    packageLock = lock // {
      packages = lib.filterAttrs (path: _: !lib.hasPrefix "node_modules/@biomejs/" path) lock.packages;
    };
  };
  npmConfigHook = importNpmLock.npmConfigHook;
  npmFlags = [ "--ignore-scripts" ];

  postPatch = ''
    # These tests generate executable scripts in temporary projects.
    substituteInPlace test/compiler.test.ts test/mcp-lint.test.ts test/mcp-native.test.ts test/wire.test.ts test/fixtures/format.mjs \
      --replace-fail '/usr/bin/env node' '${nodejs_24}/bin/node'
  '';

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm run grammar -- --verify
    npm run build:test
    node --test --test-concurrency=1 build/test/*.test.js
    runHook postCheck
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    node nix/stdio.mjs "$out/bin/blood-language-server" "$version"
    runHook postInstallCheck
  '';

  meta = {
    inherit (manifest) description;
    homepage = "https://github.com/thehumanworks/blood-language-server";
    mainProgram = manifest.name;
    platforms = import ./systems.nix;
  };
}
