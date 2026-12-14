"""The files a finished audit leaves behind: the self-contained HTML report and
its PDF, stored in AUDITS_BUCKET under audits/<projectId>/<auditId>/.

The API offers them through GET /{auditId}/artifacts/{html|pdf} (a presigned
link), reading the object keys the worker stores with the report. A file that
cannot be made or stored is skipped with a warning: the report itself is in
the database, and an audit is never failed for a missing download.
"""
import logging
import os
import shutil
import subprocess
import tempfile

from .engine import render

logger = logging.getLogger(__name__)

CHROMIUM_NAMES = ("chromium-browser", "chromium", "google-chrome", "google-chrome-stable")
CHROMIUM_MAC = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PDF_TIMEOUT_S = 180


def object_key(project_id, audit_id, name):
    return f"audits/{project_id}/{audit_id}/{name}"


def find_chromium(explicit=None):
    """The headless browser that prints the PDF: AUDITS_CHROMIUM, else the first one on
    PATH, else Chrome on a Mac. None when there is none (the PDF is then skipped)."""
    if explicit:
        return explicit if os.path.exists(explicit) or shutil.which(explicit) else None
    for name in CHROMIUM_NAMES:
        path = shutil.which(name)
        if path:
            return path
    return CHROMIUM_MAC if os.path.exists(CHROMIUM_MAC) else None


def print_pdf(html_path, pdf_path, chromium, timeout=PDF_TIMEOUT_S):
    """Print a local HTML file to PDF with headless Chromium. Raises RuntimeError when
    no usable PDF comes out."""
    profile = tempfile.mkdtemp(prefix="audit-chromium-")
    cmd = [chromium, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
           "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--no-pdf-header-footer",
           "--disable-crash-reporter", "--disable-breakpad",
           f"--user-data-dir={profile}", "--virtual-time-budget=15000",
           f"--print-to-pdf={pdf_path}", "file://" + os.path.abspath(html_path)]
    # The container user has no writable home: keep what Chromium writes there in the temp profile.
    # (Only then: moving HOME on a desktop makes Chrome slow to start.)
    env = None
    if not os.access(os.path.expanduser("~"), os.W_OK):
        env = {**os.environ, "HOME": profile, "XDG_CONFIG_HOME": profile, "XDG_CACHE_HOME": profile}
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"Chromium did not finish the PDF within {timeout}s") from None
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    ok = os.path.exists(pdf_path) and os.path.getsize(pdf_path) > 1000
    if ok:
        with open(pdf_path, "rb") as f:
            ok = f.read(5) == b"%PDF-"
    if not ok:
        raise RuntimeError(f"Chromium exited {out.returncode} without a PDF: {(out.stderr or out.stdout).strip()[-300:]}")


class Outputs:
    """`s3` is a boto3 S3 client (or anything with put_object); None with a bucket set
    makes one on first use."""

    def __init__(self, bucket=None, s3=None, chromium=None, pdf=True, region=None):
        self.bucket = bucket or None
        self._s3 = s3
        self.region = region
        self.pdf = pdf
        self.chromium = find_chromium(chromium) if pdf else None
        if pdf and not self.chromium:
            logger.warning("no Chromium found (set AUDITS_CHROMIUM): audit PDFs will be skipped")
        if not self.bucket:
            logger.warning("AUDITS_BUCKET is not set: audit HTML and PDF files will not be stored")

    def s3(self):
        if self._s3 is None:
            import boto3
            self._s3 = boto3.client("s3", region_name=self.region) if self.region else boto3.client("s3")
        return self._s3

    def _put(self, key, path, content_type):
        with open(path, "rb") as f:
            self.s3().put_object(Bucket=self.bucket, Key=key, Body=f.read(), ContentType=content_type)
        return key

    def store(self, project_id, audit_id, report, work_dir):
        """Write report.html (and report.pdf) to work_dir and upload them. Returns
        {"html": key or None, "pdf": key or None}."""
        keys = {"html": None, "pdf": None}
        html_path = os.path.join(work_dir, "report.html")
        with open(html_path, "w") as f:
            f.write(render.render(report))
        pdf_path = None
        if self.chromium:
            print_path = os.path.join(work_dir, "print.html")
            with open(print_path, "w") as f:
                f.write(render.render(report, print_mode=True))
            pdf_path = os.path.join(work_dir, "report.pdf")
            try:
                print_pdf(print_path, pdf_path, self.chromium)
            except Exception as e:  # never fail an audit over its PDF
                logger.warning("audit %s: PDF not made: %s", audit_id, str(e)[:300])
                pdf_path = None
        if not self.bucket:
            return keys
        for kind, path, ctype, name in (("html", html_path, "text/html; charset=utf-8", "report.html"),
                                        ("pdf", pdf_path, "application/pdf", "report.pdf")):
            if not path:
                continue
            try:
                keys[kind] = self._put(object_key(project_id, audit_id, name), path, ctype)
            except Exception as e:
                logger.warning("audit %s: %s not stored in %s: %s", audit_id, name, self.bucket, str(e)[:300])
        return keys

    def delete(self, keys):
        """Remove stored files (a deleted or cancelled audit). Returns the keys that are gone;
        one already missing counts as gone."""
        gone = []
        if not self.bucket:
            return gone
        for key in [k for k in keys if k]:
            try:
                self.s3().delete_object(Bucket=self.bucket, Key=key)
                gone.append(key)
            except Exception as e:
                logger.warning("%s not removed from %s: %s", key, self.bucket, str(e)[:300])
        return gone
