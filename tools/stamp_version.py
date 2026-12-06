"""Add ?v=<version> to the site's CSS/JS links so browsers fetch fresh copies
after each deploy, instead of mixing cached old files with new ones.

Run by the GitHub Pages workflow on the deploy copy only, so your source files
stay untouched:   python tools/stamp_version.py <version>
"""
import json
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION = sys.argv[1][:12] if len(sys.argv) > 1 else str(int(time.time()))

# index.html: <link href="css/..."> and <script src="js/... | vendor/...">
html = ROOT / "index.html"
text = html.read_text(encoding="utf-8")
text = re.sub(r'((?:href|src)=")((?:css|js|vendor)/[^"?]+\.(?:css|js))"', rf'\1\2?v={VERSION}"', text)
html.write_text(text, encoding="utf-8")

# js/*.js: import ... from "./x.js"
for js in (ROOT / "js").glob("*.js"):
    src = js.read_text(encoding="utf-8")
    src = re.sub(r'(from\s+"\./[^"?]+\.js)"', rf'\1?v={VERSION}"', src)
    js.write_text(src, encoding="utf-8")

# Images and data the CSS, page, scripts and config point at (the frame, icons, dithering,
# the 3D world, the sky...): ?v=<hash of the file>, so a file is fetched again exactly when it
# changes (and big ones aren't re-downloaded after every deploy just because something else did).
import hashlib


def file_hash(rel):
    path = (ROOT / rel).resolve()
    if path.is_file():
        return hashlib.sha1(path.read_bytes()).hexdigest()[:10]
    if path.is_dir():   # a folder (the sky): hash of everything in it
        h = hashlib.sha1()
        for f in sorted(p for p in path.rglob("*") if p.is_file()):
            h.update(f.relative_to(path).as_posix().encode()); h.update(f.read_bytes())
        return h.hexdigest()[:10]
    return None


def stamp(rel, base=""):
    """rel as written (no query yet) -> rel?v=hash if the file exists"""
    if "?" in rel or rel.startswith(("http:", "https:", "data:", "blob:")):
        return rel
    h = file_hash(base + rel)
    return f"{rel}?v={h}" if h else rel


ASSET = r'(?:assets|scene)/[^"\'?)\s]+'
# css: url("../assets/...")
for css in (ROOT / "css").glob("*.css"):
    src = css.read_text(encoding="utf-8")
    src = re.sub(r'url\((["\']?)\.\./(' + ASSET + r')\1\)', lambda m: f'url({m[1]}../{stamp(m[2])}{m[1]})', src)
    css.write_text(src, encoding="utf-8")
# index.html: src="assets/..."
text = html.read_text(encoding="utf-8")
text = re.sub(r'((?:src|href)=")(' + ASSET + r')"', lambda m: f'{m[1]}{stamp(m[2])}"', text)
html.write_text(text, encoding="utf-8")
# js: "assets/...png" style string literals
for js in (ROOT / "js").glob("*.js"):
    src = js.read_text(encoding="utf-8")
    src = re.sub(r'"(' + ASSET + r'\.(?:png|json|gz|bin|m4a|mp3|ogg))"', lambda m: f'"{stamp(m[1])}"', src)
    js.write_text(src, encoding="utf-8")
# config.json: the scene's files and the sky folder
cfg_path = ROOT / "config.json"
if cfg_path.exists():
    cfg_text = cfg_path.read_text(encoding="utf-8")
    cfg = json.loads(cfg_text)
    scene = cfg.get("scene") or {}
    for key in ("file", "lantern", "shadow", "particles", "sky"):
        v = scene.get(key)
        if isinstance(v, str):
            stamped = stamp(v.rstrip("/")) if key == "sky" else stamp(v)
            if key == "sky" and "?" in stamped:
                stamped = stamped.replace("?", "/?", 1)
            cfg_text = cfg_text.replace(json.dumps(v), json.dumps(stamped), 1)
    # props: the index, stamped with its whole folder (each prop is fetched with the same stamp)
    v = cfg.get("props")
    if isinstance(v, str) and "?" not in v:
        folder = stamp(v.rsplit("/", 1)[0])
        if "?" in folder:
            cfg_text = cfg_text.replace(json.dumps(v), json.dumps(v + "?" + folder.split("?", 1)[1]), 1)
    # armour: a folder of textures, stamped with its own hash
    v = cfg.get("armor")
    if isinstance(v, str) and "?" not in v:
        folder = stamp(v.rstrip("/"))
        if "?" in folder:
            cfg_text = cfg_text.replace(json.dumps(v), json.dumps(v + "?" + folder.split("?", 1)[1]), 1)
    cfg_path.write_text(cfg_text, encoding="utf-8")

# manifest.json: record the build, so open pages can tell a newer version went live
import json
manifest = ROOT / "manifest.json"
if manifest.exists():
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["build"] = VERSION
    manifest.write_text(json.dumps(data, indent=1), encoding="utf-8")

print(f"stamped version {VERSION}")
