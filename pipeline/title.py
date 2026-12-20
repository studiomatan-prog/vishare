#!/usr/bin/env python3
# Opening title for the cinematic style: couple names + date, white serif, transparent 1080x1920 PNG.
#   python3 pipeline/title.py out.png "אור ודוד" "13.12.2026"
# Pillow's basic layout (no bidi): Hebrew lines are reversed here so they read right-to-left.
import sys, os, re
from PIL import Image, ImageDraw, ImageFont, ImageFilter

out, names, date = sys.argv[1], sys.argv[2].strip(), (sys.argv[3] if len(sys.argv) > 3 else "").strip()
W, H = 1080, 1920
FONT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "fonts", "FrankRuhlLibre.ttf")
HEB = re.compile(r"[\u0590-\u05FF]")

def visual(s):
    if not HEB.search(s):
        return s
    # reverse the line, then put runs of digits/latin back in reading order
    r = s[::-1]
    return re.sub(r"[0-9A-Za-z.:/\-]+", lambda m: m.group(0)[::-1], r)

def font(size, weight):
    f = ImageFont.truetype(FONT, size, layout_engine=ImageFont.Layout.BASIC)
    try:
        f.set_variation_by_axes([weight])
    except Exception:
        pass
    return f

def spaced(draw, y, text, f, tracking, fill):
    # letter-spaced line, centred (latin gets tracking; Hebrew looks best with a little)
    chars = list(visual(text))
    widths = [draw.textlength(c, font=f) for c in chars]
    total = sum(widths) + tracking * (len(chars) - 1)
    x = (W - total) / 2
    for c, w in zip(chars, widths):
        draw.text((x, y), c, font=f, fill=fill)
        x += w + tracking

is_latin = not HEB.search(names)
big = font(104 if is_latin else 116, 420)
small = font(40, 400)
names_txt = names.upper() if is_latin else names

text = Image.new("RGBA", (W, H), (0, 0, 0, 0))
d = ImageDraw.Draw(text)
y0 = int(H * 0.60)
spaced(d, y0, names_txt, big, 14 if is_latin else 6, (255, 255, 255, 255))
if date:
    bottom = y0 + d.textbbox((0, 0), visual(names_txt), font=big)[3]   # below the lowest glyph
    d.line([(W / 2 - 70, bottom + 26), (W / 2 + 70, bottom + 26)], fill=(255, 255, 255, 200), width=2)
    spaced(d, bottom + 48, date, small, 12, (255, 255, 255, 235))

# soft shadow so it reads on bright frames
shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
shadow.putalpha(text.getchannel("A").point(lambda a: int(a * 0.55)))
shadow = shadow.filter(ImageFilter.GaussianBlur(10))
Image.alpha_composite(shadow, text).save(out)
