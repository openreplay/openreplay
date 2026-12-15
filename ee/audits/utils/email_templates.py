"""The worker's email templates: Jinja2 files under utils/html/email. base.html is the layout
(light and dark, the mobile rules), components.html its parts as macros, and each email extends the
layout (audit_ready.html, with audit_ready.txt as its plain-text part). Python only builds the
context; HTML templates escape every value. Images are paths under utils/html, which
utils/email_handler sends as inline attachments.
"""
import os

from jinja2 import Environment, FileSystemLoader, StrictUndefined, select_autoescape

DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "html", "email")

_env = Environment(loader=FileSystemLoader([DIR, os.path.dirname(DIR)]), undefined=StrictUndefined, trim_blocks=True, lstrip_blocks=True,
                   autoescape=select_autoescape(enabled_extensions=("html",), default_for_string=False, default=False))


def render(template, /, **context):
    """The template (a file under utils/html/email, else utils/html) filled with `context`."""
    return _env.get_template(template).render(**context)
