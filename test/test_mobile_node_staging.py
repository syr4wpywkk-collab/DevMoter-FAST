import importlib.util
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("stager", Path(__file__).parents[1] / "scripts/stage-mobile-node.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class StagingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.sdk = self.root / "sdk.zip"
        self.out = self.root / "out"
        self.notices = self.root / "notices"
        self.notices.mkdir()
        (self.notices / "LICENSE").write_text("synthetic fixture")
        self.elf = b"\x7fELF\x02\x01" + bytes(10) + struct.pack("<HH", 3, 183)
        self.cxx = self.root / "libc++_shared.so"
        self.cxx.write_bytes(self.elf)

    def write(self, entries):
        with zipfile.ZipFile(self.sdk, "w") as z:
            for name, value in entries.items():
                z.writestr(name, value)

    def stage(self, platform="android", sha=None):
        m.stage(platform, self.sdk, sha or m.digest(self.sdk), self.notices,
                self.out, self.cxx, m.digest(self.cxx))

    def test_android(self):
        self.write({"bin/arm64-v8a/libnode.so": self.elf, "bin/x86_64/libnode.so": b"unused"})
        self.stage()
        self.assertEqual((self.out / "lib/arm64-v8a/libnode.so").read_bytes(), self.elf)
        self.assertFalse((self.out / "lib/x86_64").exists())

    def test_wrong_digest(self):
        self.write({"bin/arm64-v8a/libnode.so": self.elf})
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.stage(sha="0"*64)
        self.assertFalse(self.out.exists())

    def test_traversal(self):
        self.write({"../escape": b"no", "bin/arm64-v8a/libnode.so": self.elf})
        with self.assertRaisesRegex(ValueError, "Unsafe"):
            self.stage()
        self.assertFalse(self.out.exists())

    def test_wrong_arch(self):
        self.write({"bin/arm64-v8a/libnode.so": b"wrong"})
        with self.assertRaisesRegex(ValueError, "arm64 ELF"):
            self.stage()

    def test_ios_device_slice(self):
        root = "NodeMobile.xcframework/"
        fw = root + "ios-arm64/NodeMobile.framework/"
        common = {"LibraryPath": "NodeMobile.framework", "SupportedPlatform": "ios", "SupportedArchitectures": ["arm64"]}
        config = {"AvailableLibraries": [
            dict(common, LibraryIdentifier="ios-arm64"),
            dict(common, LibraryIdentifier="ios-arm64-simulator", SupportedPlatformVariant="simulator")]}
        macho = b"\xcf\xfa\xed\xfe" + struct.pack("<III", 0x0100000C, 0, 6)
        self.write({root+"Info.plist": plistlib.dumps(config),
                    fw+"Info.plist": plistlib.dumps({"CFBundleExecutable": "NodeMobile"}),
                    fw+"NodeMobile": macho, fw+"Headers/node.h": b"unused"})
        self.stage("ios")
        dest = self.out / "Frameworks/NodeMobile.framework"
        self.assertEqual((dest / "NodeMobile").read_bytes(), macho)
        self.assertFalse((dest / "Headers").exists())

    def test_missing_license(self):
        (self.notices / "LICENSE").unlink()
        self.write({"bin/arm64-v8a/libnode.so": self.elf})
        with self.assertRaisesRegex(ValueError, "License"):
            self.stage()


if __name__ == "__main__":
    unittest.main()
