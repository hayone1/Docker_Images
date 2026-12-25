"""Ready upstream's built page for self-hosting: python3 prepare.py <site dir>.

Takes out the analytics script and the web fonts (the page is cross-origin isolated, and a
self-hosted app should not call other sites), hides the badge that lies over Blender's status bar
while Blender runs, and adds SOURCE.txt with the credit and the place of the source code (GPL).
"""
import pathlib
import re
import sys

site = pathlib.Path(sys.argv[1])
index = site / "index.html"
html = index.read_text(encoding="utf-8")


def cut(pattern, what):
    global html
    html, n = re.subn(pattern, "", html, flags=re.S)
    if not n:
        sys.exit(f"prepare.py: no {what} in {index}; upstream's page changed")


cut(r'<script async src="https://plausible\.io/[^>]*></script>\s*<script>\s*window\.plausible.*?</script>', "analytics script")
cut(r'<link\s[^>]*fonts\.googleapis\.com[^>]*>', "web font link")
if re.search(r'<(?:script|link|img|iframe)[^>]+(?:src|href)="https?://(?!developer\.puter\.com|puter\.com|github\.com)', html):
    sys.exit("prepare.py: the page still loads something from another site")
credit = '<style>body:has(#canvas.ready) .credit-badge { display: none; }</style>\n</head>'
html = html.replace("</head>", credit, 1)
index.write_text(html, encoding="utf-8")
(site / "SOURCE.txt").write_text(
    """Blender in the browser

Blender is free software under the GNU General Public License, version 3 or later.
Blender: https://www.blender.org (Blender is a trademark of the Blender Foundation)
WebAssembly port, by Puter (HeyPuter): https://github.com/HeyPuter/blender-wasm
Source code of the port's Blender: https://github.com/HeyPuter/blender, at the commit that
blender-wasm's Makefile pins. The build is an unchanged asset of blender-wasm's release 1.0.0.
Page scripts added here: https://github.com/hayone1/Docker_Images (craft-web/blender, craft-web/remote)
""", encoding="utf-8")
