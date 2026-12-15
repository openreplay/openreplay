import logging
import re
from email.header import Header
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

from decouple import config

from utils import smtp

logger = logging.getLogger(__name__)


def __replace_images(HTML):
    pattern_holder = re.compile(r'<img[\w\W\n]+?(src="[a-zA-Z0-9.+\/\\-]+")')
    pattern_src = re.compile(r'src="(.*?)"')
    mime_img = []
    swap = []
    for m in re.finditer(pattern_holder, HTML):
        sub = m.groups()[0]
        sub = str(re.findall(pattern_src, sub)[0])
        if sub not in swap:
            swap.append(sub)
            cid = f"img-{len(mime_img)}"
            HTML = HTML.replace(sub, f"cid:{cid}")
            sub = "utils/html/" + sub
            with open(sub, "rb") as image_file:
                img_data = image_file.read()
            mime_img.append(MIMEImage(img_data))
            mime_img[-1].add_header('Content-ID', f'<{cid}>')
    return HTML, mime_img


def send_html(BODY_HTML, SUBJECT, recipient, text=None):
    """text: the plain-text part; with it the email is multipart/alternative (text, then the HTML with
    its inline images), without it the HTML alone."""
    BODY_HTML, mime_img = __replace_images(BODY_HTML)
    if not isinstance(recipient, list):
        recipient = [recipient]
    related = MIMEMultipart('related')
    related.attach(MIMEText(BODY_HTML, 'html', "utf-8"))
    for m in mime_img:
        related.attach(m)
    if text:
        msg = MIMEMultipart('alternative')
        msg.attach(MIMEText(text, 'plain', "utf-8"))
        msg.attach(related)
    else:
        msg = related
    msg['Subject'] = Header(SUBJECT, 'utf-8')
    msg['From'] = config("EMAIL_FROM")

    with smtp.SMTPClient() as s:
        for r in recipient:
            del msg["To"]
            msg["To"] = r
            try:
                logger.info(f"Email sending to: {r}")
                s.send_message(msg)
            except Exception as e:
                logger.error("!!! Email error!")
                logger.error(e)
