# Regénère web/public/js/themes-data.js depuis app/.../ui/Themes.kt :
#   python3 web/scripts/extract-themes.py > /tmp/t.json && node web/scripts/write-themes.mjs /tmp/t.json
import re, json, sys
src = open("app/src/main/java/fr/scodocprime/app/ui/Themes.kt").read()
body = src[src.index("val all: List<ThemeSpec> = listOf("):]
# split top-level ThemeSpec( blocks by paren matching
out = []
i = 0
while True:
    j = body.find("ThemeSpec(", i)
    if j < 0: break
    depth = 0; k = j + len("ThemeSpec")
    while True:
        c = body[k]
        if c == "(": depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0: break
        k += 1
    out.append(body[j:k+1]); i = k+1
def s(pat, b, d=None):
    m = re.search(pat, b, re.S); return m.group(1) if m else d
def hexc(v): v = v[-6:]; return "#" + v.upper()
def scheme(fn, b):
    m = re.search(fn + r"\((.*?)\)\s*,\s*\n", b, re.S)
    if not m: return None
    args = dict(re.findall(r"(\w+)\s*=\s*0x([0-9A-Fa-f]{8})", m.group(1)))
    return {k: hexc(v) for k, v in args.items()}
themes = []
for b in out:
    t = {
        "id": s(r'id = "([^"]+)"', b), "name": s(r'name = "([^"]+)"', b), "emoji": s(r'emoji = "([^"]+)"', b),
        "rarity": s(r"rarity = Rarity\.(\w+)", b), "desc": s(r'description = "([^"]*)"', b, ""),
        "shop": int(s(r"shopPrice = (\d+)", b, "0")) or None, "nsfw": "nsfw = true" in b,
        "force": {"true": "dark", "false": "light"}.get(s(r"force = (true|false)", b)),
        "deco": s(r"deco = Deco\.(\w+)", b, "None"), "font": s(r"bodyFont = (\w+)", b),
        "goofy": "goofy = true" in b,
        "light": scheme("lightS", b), "dark": scheme("darkS", b),
        "preview": [hexc(x) for x in re.findall(r"0x([0-9A-Fa-f]{8})", s(r"preview = (listOf\(.*?\)\))", b, "") or "")],
        "moyenne": s(r'moyenne = "([^"]+)"', b), "appTitle": s(r'appTitle = "([^"]+)"', b),
    }
    if "KAWAII_LIGHT" in b: t["light"] = {"bg": "#FFF5FB", "surface": "#FFFFFF", "primary": "#FF2E93", "onPrimary": "#FFFFFF", "tertiary": "#9B5DE5", "onSurface": "#4A1030", "onVariant": "#8A3A66", "outline": "#F5BFDD"}
    if "KAWAII_DARK" in b: t["dark"] = {"bg": "#2A0A20", "surface": "#34102A", "primary": "#FF8CC6", "onPrimary": "#3D0024", "tertiary": "#C9A3FF", "onSurface": "#FFE3F2", "onVariant": "#F5BFDD", "outline": "#6B1E4C"}
    themes.append(t)
# base themes
for m in re.finditer(r'base\("(\w+)", "([^"]+)", "([^"]+)", (\d), listOf\(0x([0-9A-F]{8}), 0x([0-9A-F]{8})\)\)', src):
    themes.insert(len([x for x in themes if x.get("rarity") is None]), {"id": m[1], "name": m[2], "emoji": m[3], "rarity": None, "seed": int(m[4]), "preview": [hexc(m[5]), hexc(m[6])]})
json.dump(themes, sys.stdout, ensure_ascii=False, indent=0)
