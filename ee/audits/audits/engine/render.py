"""Stage 4: report.json -> one self-contained HTML page.

The page is theme-aware and has no data dependency: the report JSON is
embedded and drawn in the browser. Pass several reports to get one page with
a switcher at the top.
"""
import json
import os
import sys

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))


# The template is page content without a document shell, so it can be published as a claude.ai
# artifact (which adds its own). A file opened on its own (S3, email link, local run) needs the
# doctype, or browsers and Chromium's PDF printer fall back to quirks mode, and a viewport, or
# phones render it at desktop width.
SHELL_HEAD = ('<!doctype html>\n<html lang="en">\n'
              '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n')


def render_many(reports, title=None, print_mode=False, standalone=True):
    """`print_mode` is the copy printed to PDF: light theme and every collapsed section open.
    `standalone=False` leaves out the document shell (for publishing as an artifact)."""
    # Section-based reports (schema 4, engine/sections) have their own template.
    v4 = [r.get("schemaVersion", 0) >= 4 for r in reports]
    if any(v4) and not all(v4):
        raise ValueError("section-based reports (schema 4) and AI reports cannot share one page")
    with open(os.path.join(ENGINE_DIR, "assets", "sections.html" if all(v4) else "report.html")) as f:
        tpl = f.read()
    if not title:
        title = (reports[0]["meta"].get("auditName") or reports[0]["meta"]["title"]) + " Audit" if len(reports) == 1 else "Audit Reports"
    # Inside <script>, "</script" ends the element and "<!--" + "<script" changes how the rest is
    # parsed, so <, > and & never appear raw: JSON allows the \u escapes inside strings.
    data = (json.dumps(reports, ensure_ascii=False)
            .replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026"))
    safe_title = title.replace("&", "&amp;").replace("<", "&lt;")
    page = (tpl.replace("__TITLE__", safe_title).replace("/*__REPORTS__*/[]", data)
            .replace("/*__PRINT__*/false", "true" if print_mode else "false"))
    return SHELL_HEAD + page if standalone else page


def render(report, print_mode=False, standalone=True):
    return render_many([report], print_mode=print_mode, standalone=standalone)


if __name__ == "__main__":  # render.py [--fragment] [--title "Name"] out.html run-dir [run-dir ...]
    argv, title, standalone = sys.argv[1:], None, True
    if argv and argv[0] == "--fragment":  # no document shell: for publishing as an artifact
        standalone, argv = False, argv[1:]
    if argv and argv[0] == "--title":
        title, argv = argv[1], argv[2:]
    out, dirs = argv[0], argv[1:]
    reports = []
    for d in dirs:
        with open(os.path.join(d, "report.json")) as f:
            reports.append(json.load(f))
    with open(out, "w") as f:
        f.write(render_many(reports, title, standalone=standalone))
    print(f"[render] wrote {out} ({len(reports)} report{'s' if len(reports) != 1 else ''})")
