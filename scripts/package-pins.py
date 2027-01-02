# /// script
# requires-python = ">=3.11"
# dependencies = ["blake3==1.0.8"]
# ///
"""Emit canonical package-tree pins for the pinned release (build-time only)."""
from pathlib import Path
from blake3 import blake3
import json, os, struct, subprocess, sys

root = Path(sys.argv[1]).resolve()
rev = "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309"
if subprocess.check_output(["git", "-C", root, "rev-parse", "HEAD"], text=True).strip() != rev:
    raise SystemExit("Expected Blood 0.0.30 source checkout")
if subprocess.check_output(["git", "-C", root, "status", "--porcelain", "--", "pkg"]):
    raise SystemExit("Expected clean pkg tree")
packages = {p.parent for p in (root / "pkg").rglob("package.blood")}
pins = {}
for p in sorted(packages):
    entries = []
    for current, children, files in os.walk(p):
        d = Path(current)
        children[:] = [n for n in children if d / n not in packages]
        for file in files:
            full = d / file
            if full.is_symlink() or not full.is_file(): raise ValueError(full)
            entries.append(full.relative_to(p).as_posix())
    h = blake3(derive_key_context="blood.pkg.tree.v1")
    for rel in sorted(entries, key=lambda s: s.encode()):
        name = rel.encode(); data = (p/rel).read_bytes()
        h.update(struct.pack("<Q",len(name))+name+b"\0"+struct.pack("<Q",len(data))); h.update(data)
    pins[p.relative_to(root).as_posix()] = "blake3:"+h.hexdigest()
print(json.dumps(pins,sort_keys=True))
