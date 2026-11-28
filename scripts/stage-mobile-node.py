#!/usr/bin/env python3
"""Stage reviewed native Node SDK libraries for experimental mobile packages."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import plistlib
import re
import shutil
import stat
import struct
import tempfile
import zipfile


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def verify(path, expected):
    if not re.fullmatch(r"[0-9a-f]{64}", expected or "") or digest(path) != expected:
        raise ValueError("SHA-256 mismatch or missing reviewed digest")


def stage(platform, sdk, sha, notices, output, libcxx=None, libcxx_sha=None):
    verify(sdk, sha)
    if output.exists() or output.is_symlink():
        raise ValueError("Output must not already exist")
    if not notices.is_dir() or notices.is_symlink():
        raise ValueError("Reviewed notices directory required")
    files = list(notices.rglob("*"))
    if any(p.is_symlink() or not (p.is_file() or p.is_dir()) for p in files):
        raise ValueError("Notices must contain regular files only")
    if not any(p.is_file() and p.name.lower().startswith("license") for p in files):
        raise ValueError("License file required")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        work = Path(tmp) / "payload"
        work.mkdir()
        with zipfile.ZipFile(sdk) as archive:
            entries = {}
            for item in archive.infolist():
                name = item.filename
                p = PurePosixPath(name)
                if (not name or p.is_absolute() or ".." in p.parts or "\\" in name
                        or ":" in name or name.rstrip("/") != str(p) or name in entries):
                    raise ValueError("Unsafe or duplicate archive member")
                entries[name] = item
            if sum(x.file_size for x in entries.values()) > 1024**3:
                raise ValueError("Archive exceeds extraction limit")

            def extract(name, dest):
                item = entries[name]
                if item.is_dir() or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG):
                    raise ValueError("Expected regular SDK file")
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(item) as src, dest.open("xb") as out:
                    shutil.copyfileobj(src, out)

            if platform == "android":
                if libcxx is None:
                    raise ValueError("Matching reviewed NDK libc++_shared.so required")
                verify(libcxx, libcxx_sha)
                lib = work / "lib/arm64-v8a/libnode.so"
                extract("bin/arm64-v8a/libnode.so", lib)
                cxx = lib.with_name("libc++_shared.so")
                shutil.copyfile(libcxx, cxx)
                for binary in (lib, cxx):
                    with binary.open("rb") as f:
                        header = f.read(20)
                    if (len(header) != 20 or header[:6] != b"\x7fELF\x02\x01"
                            or struct.unpack_from("<HH", header, 16) != (3, 183)):
                        raise ValueError("Expected arm64 ELF shared library")
                meta = work / "assets/mobile-node"
            elif platform == "ios":
                root = "NodeMobile.xcframework/"
                info = entries[root + "Info.plist"]
                if info.file_size > 1024 * 1024:
                    raise ValueError("Oversized xcframework manifest")
                config = plistlib.loads(archive.read(info))
                choices = [x for x in config["AvailableLibraries"]
                           if x.get("SupportedPlatform") == "ios"
                           and not x.get("SupportedPlatformVariant")
                           and x.get("SupportedArchitectures") == ["arm64"]
                           and x.get("LibraryPath") == "NodeMobile.framework"]
                if len(choices) != 1:
                    raise ValueError("Expected one physical arm64 iOS slice")
                identifier = choices[0]["LibraryIdentifier"]
                if not re.fullmatch(r"[A-Za-z0-9_-]+", identifier):
                    raise ValueError("Invalid slice identifier")
                prefix = root + identifier + "/NodeMobile.framework/"
                fw = work / "Frameworks/NodeMobile.framework"
                for name, item in entries.items():
                    if name.startswith(prefix) and not item.is_dir():
                        relative = name[len(prefix):]
                        if relative.split("/")[0] not in ("Headers", "PrivateHeaders", "Modules", "_CodeSignature"):
                            extract(name, fw / relative)
                with (fw / "Info.plist").open("rb") as f:
                    if plistlib.load(f).get("CFBundleExecutable") != "NodeMobile":
                        raise ValueError("Unexpected framework executable")
                binary = fw / "NodeMobile"
                with binary.open("rb") as f:
                    header = f.read(16)
                if (len(header) != 16 or header[:4] != b"\xcf\xfa\xed\xfe"
                        or struct.unpack_from("<I", header, 4)[0] != 0x0100000C
                        or struct.unpack_from("<I", header, 12)[0] != 6):
                    raise ValueError("Expected arm64 Mach-O dylib")
                binary.chmod(0o755)
                meta = work / "MobileNode"
            else:
                raise ValueError("Unsupported platform")
        meta.mkdir(parents=True, exist_ok=True)
        shutil.copytree(notices, meta / "notices")
        manifest = dict(platform=platform, experimental=True, runtimeStarted=False,
                        sdkSha256=sha)
        if platform == "android":
            manifest["libcxxSha256"] = libcxx_sha
        (meta / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        work.rename(output)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("platform", choices=["android", "ios"])
    p.add_argument("--sdk", type=Path, required=True)
    p.add_argument("--sha256", required=True)
    p.add_argument("--notices", type=Path, required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--libcxx", type=Path)
    p.add_argument("--libcxx-sha256")
    a = p.parse_args()
    try:
        stage(a.platform, a.sdk, a.sha256, a.notices, a.output, a.libcxx, a.libcxx_sha256)
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, plistlib.InvalidFileException) as e:
        p.exit(1, f"Mobile Node staging failed: {e}\n")


if __name__ == "__main__":
    main()
