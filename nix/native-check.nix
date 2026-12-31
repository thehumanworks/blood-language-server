{
  pkgs,
  command,
  version,
  mode,
}:
pkgs.runCommand "blood-mcp-${mode}-check" { } ''
  export HOME="$TMPDIR/home"
  mkdir -p "$HOME" "project with spaces"
  cd "project with spaces"
  echo 'Package { name: "example", src: "." }' > package.blood
  echo 'pub fn f(x: bool) -> bool { let unused = 1u64; x }' > lib.blood
  ${pkgs.nodejs_24}/bin/node --input-type=module <<'JS'
  import {checkMcp} from "${../scripts/installed-mcp.mjs}";
  await checkMcp("${command}", process.cwd(), {HOME: process.env.HOME, PATH: ""}, "${version}", "${mode}");
  JS
  touch "$out"
''
