#!/usr/bin/env python3
"""Zip the plugin into build/<name>.pbw. A plugin-only pbw has no watch binary,
so no Pebble SDK is needed: just appinfo.json plus the files it names."""
import base64
import json
import pathlib
import zipfile

root = pathlib.Path(__file__).resolve().parent.parent
pkg = json.loads((root / "package.json").read_text())
pebble = pkg["pebble"]
appinfo = {
    **pebble,
    "manifestVersion": 2,
    "shortName": pebble["displayName"],
    "longName": pebble["displayName"],
    "companyName": pkg.get("author", ""),
    "versionLabel": pkg["version"],
    "resources": {"media": []},
    "watchapp": {"watchface": False},
    # The app's plugin list shows this; tintable so it follows light/dark theme.
    "images": {
        "list": "data:image/svg+xml;base64," + base64.b64encode((root / "src" / "icon.svg").read_bytes()).decode(),
        "listTintable": True,
    },
}
out = root / "build" / f"{pkg['name']}.pbw"
out.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("appinfo.json", json.dumps(appinfo, indent=2))
    for name in (pebble["plugin"]["script"], pebble["configPage"]):
        z.write(root / name, name)
print(f"packaged {out}")
