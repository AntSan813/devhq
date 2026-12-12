#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=11"]
# ///
"""Turn a PR's captured screenshots into the media its description shows.

    uv run pr_media.py gif FRAMES_DIR OUT.gif [--width PX] [--sheet SHEET.png]
    uv run pr_media.py pair BEFORE.png AFTER.png OUT.png [--width 1600] [--labels LEFT RIGHT]

`gif` assembles every `*.png` in FRAMES_DIR, in name order, into one looping
GIF with a caption strip under each frame. A frame's name says what it shows
and, optionally, how long it holds:

    03-pill-added-to-the-message-box@2000.png

The caption is the words after the leading number ("Pill added to the message
box"); `@2000` holds the frame for 2000 ms, else 1500. The last frame holds at
least 3000 ms so the end state is readable before the loop restarts. Adjacent
frames with identical pixels merge into one, so a wait that changed nothing
costs a reader no time. Frames of different sizes are scaled to one width and
padded to the tallest. That width is the widest frame's, at most 1600, unless
`--width` names one; shrinking frames below three quarters of their width
warns on stderr, because text stops being readable. A GIF over GitHub's 10 MB
image cap is re-encoded narrower until it fits, and the command fails if it
cannot.

`--sheet` also writes a contact sheet of every frame as it appears in the GIF,
for checking the result by eye: a GIF read as an image shows only its first
frame.

`pair` puts BEFORE and AFTER side by side under "Before" and "After" labels,
each scaled to half of `--width`. `--labels` names the halves otherwise, for a
source beside what the change made of it, where "Before" would be untrue.

Both print one JSON line describing what they wrote.
"""

import argparse
import json
import re
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFont

MAX_BYTES = 10 * 1024 * 1024
DEFAULT_HOLD = 1500
LAST_HOLD = 3000
MIN_WIDTH = 560
MAX_WIDTH = 1600
LEGIBLE_SCALE = 0.75
BAR = 44
INK = (255, 255, 255)
BAR_FILL = (24, 24, 27)
PAGE = (255, 255, 255)
NAME = re.compile(r"^\d+[-_ ]*(?P<words>.*?)(?:@(?P<ms>\d+))?$")


def font(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.load_default(size=size)


def parse_name(stem: str) -> tuple[str, int]:
    match = NAME.match(stem)
    words = (match["words"] if match else stem).replace("-", " ").replace("_", " ").strip()
    hold = int(match["ms"]) if match and match["ms"] else DEFAULT_HOLD
    return words[:1].upper() + words[1:], hold


def scaled(image: Image.Image, width: int) -> Image.Image:
    if image.width == width:
        return image
    return image.resize((width, round(image.height * width / image.width)), Image.LANCZOS)


def padded(image: Image.Image, height: int) -> Image.Image:
    if image.height == height:
        return image
    canvas = Image.new("RGB", (image.width, height), PAGE)
    canvas.paste(image, (0, 0))
    return canvas


def captioned(image: Image.Image, caption: str, step: str) -> Image.Image:
    canvas = Image.new("RGB", (image.width, image.height + BAR), BAR_FILL)
    canvas.paste(image, (0, 0))
    draw = ImageDraw.Draw(canvas)
    text = font(20)
    right = draw.textlength(step, font=text)
    draw.text((14, image.height + BAR / 2), caption, fill=INK, font=text, anchor="lm")
    draw.text((image.width - 14 - right, image.height + BAR / 2), step, fill=INK, font=text, anchor="lm")
    return canvas


def load_frames(directory: Path) -> list[tuple[Image.Image, str, int]]:
    paths = sorted(directory.glob("*.png"))
    if not paths:
        sys.exit(f"pr_media: no .png frames in {directory}")
    return [(Image.open(path).convert("RGB"), *parse_name(path.stem)) for path in paths]


def merged(frames: list[tuple[Image.Image, str, int]]) -> list[tuple[Image.Image, str, int]]:
    """Fold each frame identical to the one before it into that frame's hold."""
    result: list[tuple[Image.Image, str, int]] = []
    for image, caption, hold in frames:
        last = result[-1] if result else None
        if last and last[1] == caption and last[0].size == image.size and not ImageChops.difference(last[0], image).getbbox():
            result[-1] = (last[0], caption, last[2] + hold)
        else:
            result.append((image, caption, hold))
    return result


def render(frames: list[tuple[Image.Image, str, int]], width: int) -> list[Image.Image]:
    images = [scaled(image, width) for image, _, _ in frames]
    height = max(image.height for image in images)
    captions = [caption for _, caption, _ in frames]
    steps = list(dict.fromkeys(captions))
    return [
        captioned(padded(image, height), caption, f"{steps.index(caption) + 1}/{len(steps)}")
        for image, caption in zip(images, captions)
    ]


def write_gif(frames: list[Image.Image], holds: list[int], out: Path) -> int:
    palettes = [frame.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE) for frame in frames]
    palettes[0].save(out, save_all=True, append_images=palettes[1:], duration=holds, loop=0, optimize=True, disposal=1)
    return out.stat().st_size


def write_sheet(frames: list[Image.Image], holds: list[int], out: Path) -> None:
    thumbs = [scaled(frame, 480) for frame in frames]
    columns = min(3, len(thumbs))
    rows = -(-len(thumbs) // columns)
    cell_w, cell_h = 480 + 12, max(thumb.height for thumb in thumbs) + 34
    sheet = Image.new("RGB", (columns * cell_w + 12, rows * cell_h + 12), (228, 228, 231))
    draw = ImageDraw.Draw(sheet)
    for index, (thumb, hold) in enumerate(zip(thumbs, holds)):
        x, y = 12 + (index % columns) * cell_w, 12 + (index // columns) * cell_h
        draw.text((x, y), f"frame {index + 1} · {hold} ms", fill=(24, 24, 27), font=font(16))
        sheet.paste(thumb, (x, y + 22))
    sheet.save(out)


def gif(args: argparse.Namespace) -> dict:
    frames = merged(load_frames(Path(args.frames)))
    holds = [hold for _, _, hold in frames]
    holds[-1] = max(holds[-1], LAST_HOLD)
    out = Path(args.out)
    widest = max(image.width for image, _, _ in frames)
    width = args.width or min(widest, MAX_WIDTH)
    while True:
        rendered = render(frames, width)
        size = write_gif(rendered, holds, out)
        if size <= MAX_BYTES:
            break
        if width <= MIN_WIDTH:
            out.unlink()
            sys.exit(f"pr_media: {out.name} is {size} bytes at {width}px, over GitHub's 10 MB cap; use fewer frames")
        width = max(MIN_WIDTH, int(width * 0.8))
    scale = round(width / widest, 2)
    if scale < LEGIBLE_SCALE:
        print(f"pr_media: {out.name} shrinks frames to {scale:.0%} of their width; crop the capture or pass a larger --width", file=sys.stderr)
    if args.sheet:
        write_sheet(rendered, holds, Path(args.sheet))
    return {"out": str(out), "frames": len(rendered), "seconds": sum(holds) / 1000, "width": width, "scale": scale, "bytes": size}


def pair(args: argparse.Namespace) -> dict:
    half = args.width // 2
    sides = [scaled(Image.open(path).convert("RGB"), half) for path in (args.before, args.after)]
    height = max(side.height for side in sides)
    canvas = Image.new("RGB", (half * 2 + 12, height + BAR), (228, 228, 231))
    draw = ImageDraw.Draw(canvas)
    for index, (side, label) in enumerate(zip(sides, args.labels)):
        x = index * (half + 12)
        canvas.paste(padded(side, height), (x, BAR))
        draw.text((x + 14, BAR / 2), label, fill=BAR_FILL, font=font(22), anchor="lm")
    canvas.save(args.out)
    return {"out": args.out, "width": canvas.width, "height": canvas.height, "bytes": Path(args.out).stat().st_size}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    g = commands.add_parser("gif")
    g.add_argument("frames")
    g.add_argument("out")
    g.add_argument("--width", type=int)
    g.add_argument("--sheet")
    g.set_defaults(run=gif)
    p = commands.add_parser("pair")
    p.add_argument("before")
    p.add_argument("after")
    p.add_argument("out")
    p.add_argument("--width", type=int, default=1600)
    p.add_argument("--labels", nargs=2, default=["Before", "After"], metavar=("LEFT", "RIGHT"))
    p.set_defaults(run=pair)
    args = parser.parse_args()
    print(json.dumps(args.run(args)))


if __name__ == "__main__":
    main()
