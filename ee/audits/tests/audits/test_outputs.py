"""The files a finished audit leaves behind: HTML always, PDF when Chromium is there,
and neither ever fails the audit.

Run from ee/audits: python -m unittest discover -s tests -t .
"""
import os
import re
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from audits import outputs  # noqa: E402
from audits.engine import render  # noqa: E402

REPORT = {"schemaVersion": 3, "health": 61, "reportType": {"key": "page", "title": "Page or feature report"},
          "meta": {"title": "Checkout", "auditName": "Checkout"},
          "summary": {"headline": "Two controls fail often.", "body": "", "findings": []}}


class FakeS3:
    def __init__(self, fail=False):
        self.put, self.fail = {}, fail

    def put_object(self, Bucket, Key, Body, ContentType):
        if self.fail:
            raise RuntimeError("AccessDenied")
        self.put[Key] = (Bucket, ContentType, Body[:5])


def fake_chromium(exit_code=0, write_pdf=True):
    """A stand-in browser: writes a tiny valid-looking PDF where --print-to-pdf points."""
    d = tempfile.mkdtemp()
    path = os.path.join(d, "chromium")
    body = "%PDF-1.7\n" + "x" * 2000
    with open(path, "w") as f:
        f.write("#!/bin/sh\n"
                "for a in \"$@\"; do case $a in --print-to-pdf=*) out=${a#--print-to-pdf=};; esac; done\n" +
                (f"printf '%s' '{body}' > \"$out\"\n" if write_pdf else "") +
                f"exit {exit_code}\n")
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
    return path


class Outputs(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()

    def test_html_and_pdf_are_stored_with_their_content_types(self):
        s3 = FakeS3()
        o = outputs.Outputs("bucket", s3=s3, chromium=fake_chromium())
        keys = o.store(7, "aid", REPORT, self.work)
        self.assertEqual(keys, {"html": "audits/7/aid/report.html", "pdf": "audits/7/aid/report.pdf"})
        self.assertEqual(s3.put["audits/7/aid/report.html"], ("bucket", "text/html; charset=utf-8", b"<!doc"))
        self.assertEqual(s3.put["audits/7/aid/report.pdf"], ("bucket", "application/pdf", b"%PDF-"))
        with open(os.path.join(self.work, "print.html")) as f:
            self.assertIn("const PRINT = true;", f.read())
        with open(os.path.join(self.work, "report.html")) as f:
            self.assertIn("const PRINT = false;", f.read())

    def test_no_chromium_means_html_only(self):
        s3 = FakeS3()
        o = outputs.Outputs("bucket", s3=s3, chromium="/nonexistent/chromium")
        self.assertIsNone(o.chromium)
        self.assertEqual(o.store(7, "aid", REPORT, self.work), {"html": "audits/7/aid/report.html", "pdf": None})

    def test_a_broken_browser_skips_the_pdf_without_failing(self):
        s3 = FakeS3()
        o = outputs.Outputs("bucket", s3=s3, chromium=fake_chromium(exit_code=1, write_pdf=False))
        self.assertEqual(o.store(7, "aid", REPORT, self.work), {"html": "audits/7/aid/report.html", "pdf": None})

    def test_storage_errors_are_not_fatal(self):
        o = outputs.Outputs("bucket", s3=FakeS3(fail=True), chromium=fake_chromium())
        self.assertEqual(o.store(7, "aid", REPORT, self.work), {"html": None, "pdf": None})

    def test_no_bucket_writes_files_locally_only(self):
        o = outputs.Outputs(None, chromium=fake_chromium())
        self.assertEqual(o.store(7, "aid", REPORT, self.work), {"html": None, "pdf": None})
        self.assertTrue(os.path.exists(os.path.join(self.work, "report.html")))
        self.assertTrue(os.path.exists(os.path.join(self.work, "report.pdf")))

    def test_the_stored_page_is_a_full_document(self):
        page = render.render(REPORT)
        self.assertTrue(page.startswith("<!doctype html>"))
        self.assertIn('name="viewport"', page)
        self.assertFalse(render.render(REPORT, standalone=False).startswith("<!doctype"))

    def test_pdf_off(self):
        o = outputs.Outputs("bucket", s3=FakeS3(), pdf=False)
        self.assertIsNone(o.chromium)
        self.assertIsNone(o.store(7, "aid", REPORT, self.work)["pdf"])


@unittest.skipUnless(outputs.find_chromium(), "no Chromium/Chrome on this machine")
class RealChromium(unittest.TestCase):
    def test_prints_the_report_to_pdf(self):
        work = tempfile.mkdtemp()
        html = os.path.join(work, "print.html")
        with open(html, "w") as f:
            f.write(render.render(REPORT, print_mode=True))
        pdf = os.path.join(work, "report.pdf")
        outputs.print_pdf(html, pdf, outputs.find_chromium())
        with open(pdf, "rb") as f:
            self.assertEqual(f.read(5), b"%PDF-")

    def test_the_analytics_report_prints_one_16_9_page_per_slide(self):
        meta = {"title": "Weekly", "auditName": "Weekly", "projectName": "Shop", "orgName": "Acme", "sessions": 49, "users": 20,
                "generatedAt": "2026-11-18T10:00:00Z", "createdBy": "", "scope": {"kind": "full", "name": "Full traffic", "filter": ""},
                "period": {"start": "2026-11-11", "end": "2026-11-17", "days": 7, "gaps": [], "note": ""},
                "compare": {"available": False, "gaps": [], "missingBefore": "2026-11-10"}, "sample": None}
        tile = {"key": "sessions", "label": "Sessions", "value": 49, "prev": None, "unit": "count", "better": "up",
                "series": [7] * 7, "prevSeries": None}
        report = {"schemaVersion": 4, "reportType": {"key": "analytics", "sections": ["web.numbers"]}, "meta": meta,
                  "summary": {"headline": "49 sessions.", "findings": []},
                  "sections": [{"key": "web.numbers", "group": "web", "kind": "data", "block": "numbers", "data": {"metrics": [tile]}}]}
        work = tempfile.mkdtemp()
        html, pdf = os.path.join(work, "print.html"), os.path.join(work, "report.pdf")
        with open(html, "w") as f:
            f.write(render.render(report, print_mode=True))
        outputs.print_pdf(html, pdf, outputs.find_chromium())
        with open(pdf, "rb") as f:
            data = f.read()
        self.assertEqual(len(re.findall(rb"/Type\s*/Page[^s]", data)), 4)  # cover, contents, traffic, notes
        self.assertEqual(set(re.findall(rb"/MediaBox\s*\[([^\]]*)\]", data)), {b"0 0 1200 675.12"})  # 1600x900 px


if __name__ == "__main__":
    unittest.main()
