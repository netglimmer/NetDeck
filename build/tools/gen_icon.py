#!/usr/bin/env python3
"""Regenerate every NetDeck icon asset from build/tools/netdeck-mark.svg.

Rasterizes the master with headless Chromium (full SVG gradient/filter support),
then derives all PNG sizes and the multi-resolution ICO with ImageMagick.
"""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SVG = ROOT / 'build' / 'tools' / 'netdeck-mark.svg'
ASSETS = ROOT / 'netdeck' / 'assets'
SIZES = [16, 24, 32, 48, 64, 128, 256, 512]


def run(args):
    proc = subprocess.run(args, capture_output=True, text=True)
    if proc.returncode != 0:
        raise SystemExit(f'command failed: {args}\n{proc.stdout}\n{proc.stderr}')
    return proc


def main():
    chromium = shutil.which('chromium') or shutil.which('chromium-browser')
    magick = shutil.which('magick') or shutil.which('convert')
    if not chromium or not magick:
        raise SystemExit('chromium and ImageMagick are required')
    master = ROOT / 'build' / 'tmp' / 'netdeck-mark-1024.png'
    master.parent.mkdir(parents=True, exist_ok=True)
    run([chromium, '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
         '--default-background-color=00000000', '--window-size=1024,1024',
         f'--screenshot={master}', SVG.as_uri()])
    for size in SIZES:
        target = ASSETS / f'icon-{size}.png'
        run([magick, str(master), '-filter', 'Lanczos', '-resize', f'{size}x{size}',
             '-strip', str(target)])
        print(f'icon-{size}.png')
    shutil.copyfile(ASSETS / 'icon-512.png', ASSETS / 'netdeck-icon.png')
    shutil.copyfile(ASSETS / 'icon-32.png', ASSETS / 'netdeck-tray.png')
    ico_inputs = [str(ASSETS / f'icon-{size}.png') for size in SIZES if size <= 256]
    run([magick, *ico_inputs, str(ASSETS / 'netdeck.ico')])
    print('netdeck.ico')
    for layer in range(7):
        proc = run([magick, f'{ASSETS / "netdeck.ico"}[{layer}]', '-alpha', 'extract',
                    '-crop', '1x1+0+0', '-format', '%[fx:u.p{0,0}]', 'info:'])
        if float(proc.stdout.strip()) > 0.02:
            raise SystemExit(f'ico layer {layer} corner is not transparent: {proc.stdout}')
    print('corner transparency ok')


if __name__ == '__main__':
    sys.exit(main())