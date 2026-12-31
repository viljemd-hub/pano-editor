#!/usr/bin/env python3
"""
Deploy helper for a Pano Editor project folder: resizes/compresses every
photo into a throwaway copy, then rsyncs that copy to a remote web host and
fixes its permissions there - without ever touching the source project.

Usage:
  python3 deploy_pano.py <source-project-dir> <user@host:/remote/path/> [options]

Example:
  python3 deploy_pano.py ./3d_slike server@192.168.2.146:/var/www/html/slike/property/pano/

Options:
  --max-size N     Longest side in pixels after resize (default: 1800)
  --quality N      JPEG quality, 1-95 (default: 82)
  --group NAME     Group to chgrp the deployed files to on the remote host (default: www-data)
  --dry-run        Build the compressed copy locally but skip the rsync/ssh steps

Requires Pillow (`pip install pillow`) locally, and `rsync`/`ssh` with access
to the remote host. Never modifies the source folder - always builds a
temporary compressed copy first, so your original (possibly full-resolution)
photos stay exactly as they are.
"""
import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    from PIL import Image, ImageOps
except ImportError:
    sys.exit("Pillow is required: pip install pillow")

IMAGE_SUFFIXES = {".jpg", ".jpeg"}


def compress_tree(src: Path, dst: Path, max_size: int, quality: int) -> None:
    for item in src.rglob("*"):
        rel = item.relative_to(src)
        target = dst / rel
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        if item.suffix.lower() not in IMAGE_SUFFIXES:
            # project.json, meta.json, etc. - copied verbatim, no export-backup JSON noise
            if item.name.startswith("pano-project"):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, target)
            continue

        target.parent.mkdir(parents=True, exist_ok=True)
        im = Image.open(item)
        im = ImageOps.exif_transpose(im)  # bake in correct rotation, drop the tag
        im = im.convert("RGB")
        w, h = im.size
        longest = max(w, h)
        if longest > max_size:
            scale = max_size / longest
            im = im.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
        im.save(target, "JPEG", quality=quality, optimize=True)
        print(f"  {rel}  {w}x{h} -> {im.size[0]}x{im.size[1]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", help="Path to the project folder (contains project.json, set-*/ subfolders)")
    ap.add_argument("destination", help="rsync destination, e.g. user@host:/var/www/html/slike/property/pano/")
    ap.add_argument("--max-size", type=int, default=1800)
    ap.add_argument("--quality", type=int, default=82)
    ap.add_argument("--group", default="www-data")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    src = Path(args.source).resolve()
    if not src.is_dir():
        sys.exit(f"Not a directory: {src}")
    if not (src / "project.json").exists():
        sys.exit(f"No project.json in {src} - is this a Pano Editor project folder?")

    with tempfile.TemporaryDirectory(prefix="pano-deploy-") as tmp:
        staged = Path(tmp) / "pano"
        staged.mkdir()
        print(f"Compressing {src} -> {staged} (max {args.max_size}px, quality {args.quality}) ...")
        compress_tree(src, staged, args.max_size, args.quality)

        total = sum(f.stat().st_size for f in staged.rglob("*") if f.is_file())
        print(f"Done. Staged size: {total / 1_000_000:.1f} MB")

        if args.dry_run:
            print(f"--dry-run set, not deploying. Staged copy left at: {staged}")
            input("Press Enter to clean up the temp copy... ")
            return

        dest = args.destination if args.destination.endswith("/") else args.destination + "/"
        print(f"rsync --delete {staged}/ -> {dest}")
        subprocess.run(["rsync", "-a", "--delete", f"{staged}/", dest], check=True)

        host, remote_path = dest.split(":", 1)
        fix_cmd = (
            f"chgrp -R {args.group} '{remote_path}' && "
            f"find '{remote_path}' -type d -exec chmod 2775 {{}} \\; && "
            f"find '{remote_path}' -type f -exec chmod 664 {{}} \\;"
        )
        print(f"ssh {host} fixing permissions ...")
        subprocess.run(["ssh", host, fix_cmd], check=True)

    print("Deployed.")


if __name__ == "__main__":
    main()
