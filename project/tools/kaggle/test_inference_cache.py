"""Checks the cache rules without a GPU: only the calls to system programs are replaced."""
import contextlib
import io
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path

import inference_cache as cache

KAGGLE = {"machine": "x86_64", "glibc": "2.35", "cuda": "13.0", "gpuArchitectures": ["75"], "gpus": ["Tesla T4", "Tesla T4"]}


class CacheTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.saved = (cache.machine, cache.linked_libraries, cache.run)
        self.addCleanup(self.put_back)
        self.here, self.missing, self.devices, self.starts = dict(KAGGLE), [], "CUDA0: Tesla T4\nCUDA1: Tesla T4", 0
        self.bin = self.dir / "build" / "bin"
        self.bin.mkdir(parents=True)
        (self.bin / "llama-server").write_bytes(b"server")
        (self.bin / "libggml-cuda.so").write_bytes(b"cuda backend")
        (self.dir / "build" / "CMakeCache.txt").write_text("GGML_CUDA:BOOL=ON\nGGML_CUDA_NO_VMM:BOOL=ON\nCMAKE_CUDA_ARCHITECTURES:STRING=75\nGGML_NATIVE:BOOL=ON\n")
        cache.machine = lambda: self.here
        cache.linked_libraries = lambda binary, env=None: ({"libggml-cuda.so": str(self.bin / "libggml-cuda.so"), "libcudart.so.13": "/usr/lib/libcudart.so.13"}, self.missing)
        cache.run = self.fake_run

    def put_back(self):
        cache.machine, cache.linked_libraries, cache.run = self.saved

    def fake_run(self, cmd, env=None, timeout=60):
        if "--list-devices" in cmd:
            return 0, self.devices
        return (self.starts, "version: 1 (7b923e60)") if "--version" in cmd else (1, "")

    def quiet(self, f, *args):
        with contextlib.redirect_stdout(io.StringIO()):
            return f(*args)

    def create(self):
        return self.quiet(cache.create, self.dir / "build", self.dir / "out", cache.REVISION)

    def restore(self, archive):
        return self.quiet(cache.restore, archive, self.dir / "restored")

    def refused(self, archive, reason):
        with self.assertRaisesRegex(cache.Unfit, reason):
            self.restore(archive)
        self.assertFalse((self.dir / "restored").exists())

    def test_restores_what_was_saved(self):
        server = self.restore(self.create())
        self.assertEqual(server.read_bytes(), b"server")
        self.assertEqual((server.parent / "libggml-cuda.so").read_bytes(), b"cuda backend")
        meta = json.loads((server.parent / "relay-cache.json").read_text())
        self.assertEqual(meta["revision"], cache.REVISION)
        self.assertEqual(meta["cmake"]["GGML_CUDA_NO_VMM"], "ON")
        self.assertEqual(meta["needsFromSystem"], ["libcudart.so.13"])
        self.restore(self.dir / "out" / cache.NAME)  # a second restore replaces the first

    def test_refuses_another_machine(self):
        archive = self.create()
        for change, reason in [({"gpuArchitectures": ["60"]}, "architecture 75, this GPU is 60"), ({"cuda": "12.4"}, "CUDA 13.0"), ({"cuda": None}, "no NVIDIA GPU"), ({"glibc": "2.31"}, "glibc 2.35"), ({"machine": "aarch64"}, "aarch64")]:
            self.here = dict(KAGGLE, **change)
            self.refused(archive, reason)

    def test_refuses_what_does_not_run(self):
        archive = self.create()
        self.missing = ["libcudart.so.13"]
        self.refused(archive, "missing libraries: libcudart")
        self.missing, self.devices = [], "Available devices:"
        self.refused(archive, "no CUDA device")
        self.starts = 1
        self.refused(archive, "does not start")

    def rewrite(self, archive, change):
        with tarfile.open(archive) as tar:
            files = {m.name: tar.extractfile(m).read() for m in tar.getmembers()}
        change(files)
        other = self.dir / "changed.tar.gz"
        with tarfile.open(other, "w:gz") as tar:
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return other

    def test_refuses_a_damaged_or_changed_archive(self):
        archive = self.create()
        self.refused(self.rewrite(archive, lambda f: f.update({"llama-server": b"other"})), "damaged")
        self.refused(self.rewrite(archive, lambda f: f.update({"../escape": b"x"})), "does not name")
        self.refused(self.rewrite(archive, lambda f: f.pop("libggml-cuda.so")), "missing file")
        self.refused(self.rewrite(archive, lambda f: f.update({"relay-cache.json": f["relay-cache.json"].replace(b'"links": {', b'"links": {"libx.so": "/etc/passwd"')})), "outside the cache")
        archive.write_bytes(archive.read_bytes()[:-1] + b"!")
        self.refused(archive, "damaged")

    def test_restores_what_kaggle_unpacked(self):
        archive = self.create()
        folder = self.dir / "input"
        with tarfile.open(archive) as tar:
            for m in tar.getmembers():
                folder.mkdir(exist_ok=True)
                (folder / m.name).write_bytes(tar.extractfile(m).read())
        self.assertEqual(self.restore(folder).read_bytes(), b"server")
        (folder / "llama-server").write_bytes(b"other")
        with self.assertRaisesRegex(cache.Unfit, "damaged"):
            self.restore(folder)

    def test_recognises_the_first_build_only_by_its_exact_contents(self):
        fake = self.dir / "first.tar.gz"
        with tarfile.open(fake, "w:gz") as tar:
            for name in cache.FIRST_BUILD["files"]:
                info = tarfile.TarInfo("bin/" + name)
                info.size = 1
                tar.addfile(info, io.BytesIO(b"x"))
        self.refused(fake, "damaged")
        real = os.environ.get("RELAY_LLAMA_ARCHIVE")
        if real:
            server = self.restore(real)
            self.assertEqual(cache.sha256(server.parent / "libggml-cuda.so.1"), cache.FIRST_BUILD["files"]["libggml-cuda.so.1.3.0"]["sha256"])

    def test_leaves_a_folder_it_did_not_make(self):
        archive = self.create()
        (self.dir / "restored").mkdir()
        (self.dir / "restored" / "mine.txt").write_text("keep")
        with self.assertRaises(SystemExit):
            self.restore(archive)
        self.assertEqual((self.dir / "restored" / "mine.txt").read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
