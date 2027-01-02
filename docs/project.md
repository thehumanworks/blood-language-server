# Project membership and rename

Open the directory containing `workspace.blood`, or the package root for a standalone project. Project-wide rename needs one verified root. Local information such as document symbols remains available when the server cannot verify the project.

## Which files participate

```blood
// workspace.blood
Workspace { members: [".", "packages/*"] }
```

```blood
// package.blood
Package { name: "demo", src: "src" }
```

Here the root package owns `src/main.blood` and `src/helper_tests.🩸`. An old copy under `legacy/` is outside the package. A directory such as `packages/shared` with its own `package.blood` is a separate workspace member and uses its own source directory. An open buffer outside the selected project disables project-wide rename.

The server reads the parsed manifest fields. It interprets ordinary quoted names and paths, including comments between fields and list entries. The package source directory defaults to the package root. An intervening `package.blood` stops the parent's walk, even when the nested package is unlisted. Both test and production files participate. A nested source module can itself be named `workspace.blood`.

A workspace selects packages by explicit directory, `*` for direct children or `**` for all descendants. A prefix such as `packages/**` limits the search to that subtree. The workspace root contributes sources only when listed as `"."`. Its package manifest can still supply an entry point. Local dependency declarations must identify selected members by name, optionally with a matching `.Path`. The implicit standard library is allowed.

## Where the server stops

Missing, ambiguous, incomplete or unsupported manifest data disables project-wide edits. Examples include nested workspace manifests, nonempty `batches` or `unloaded` lists, external package dependencies, manifest aliases and computed or escaped source paths. Blood's pathspec rules differ between standalone and workspace loads. Matching those lists as ordinary shell globs can silently select the wrong files. Root `target/` also needs care because the checker can load files that the strict rewrite walk prunes.

The server checks source membership. It does not validate every manifest setting, reproduce package authorization, or infer generated bindings. A successful membership check still needs complete indexing, name resolution and edit validation.

## Verification

Run `npm test` with `BLOOD_BIN` set to the absolute path of Blood 0.0.30 for the optional native loader comparison. The probe varies source selection while leaving an unresolved call outside `src`. The ordinary tests compare the membership algorithm to independent forward walks over 4,096 nested package layouts and member selections. A workspace regression checks the edit list and invalidation after opening an excluded file or changing a manifest.

For compiler upgrades compare [checkout discovery](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/workspace/discover.blood), [manifest decoding](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/workspace/manifest/parse.blood) and [source walks](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/workspace/manifest.blood). Extend the native probe before admitting additional selection forms.
