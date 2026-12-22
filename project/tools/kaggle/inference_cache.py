"""Saves a compiled llama-server once and reuses it in later Kaggle sessions.

  python inference_cache.py create  --build /path/to/llama.cpp/build [--revision <commit>] [--out /kaggle/working]
  python inference_cache.py restore [--archive <file>] [--to /tmp/relay-llama]
  python inference_cache.py start   --server <llama-server> --model <file.gguf> [--port 8080] [--ctx 16384]

restore prints the path of a checked, working llama-server and exits 0. It exits 3 when the cache does
not fit this machine; only then is a rebuild necessary. Model weights are never put in the archive.
Uses only the Python standard library.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path, PurePosixPath

NAME = "relay-llama-cuda-t4.tar.gz"
FORMAT = "relay-llama-cache/1"
REVISION = "7b923e60af99239b876f33c192b736623ab573cf"
CMAKE_FLAGS = ["-DGGML_CUDA=ON", "-DGGML_CUDA_NO_VMM=ON", "-DCMAKE_CUDA_ARCHITECTURES=75", "-DCMAKE_BUILD_TYPE=Release", "-DLLAMA_CURL=OFF"]
# The archive built on 2026-12-22, which holds only a bin/ folder. Its contents are pinned here instead of in the archive.
FIRST_BUILD = {
    "format": FORMAT,
    "revision": REVISION,
    "cmake": {"GGML_CUDA": "ON", "GGML_CUDA_NO_VMM": "ON", "CMAKE_CUDA_ARCHITECTURES": "75"},
    "builtFor": {"machine": "x86_64", "glibc": None, "cuda": "13.0", "gpuArchitectures": ["75"], "cpuNative": True, "cpu": None},
    "files": {
        "libggml-base.so.1.3.0": {"sha256": "974fbc0bdec7346ce577fe08cd6731f556ba9d2cc2032bd16ab799da470849e6", "bytes": 1001352},
        "libggml-cpu.so.1.3.0": {"sha256": "26e41d0bc77047be8e0a083b87402ef0d4dd773217dd79092b51b5ef24429d3d", "bytes": 1639208},
        "libggml-cuda.so.1.3.0": {"sha256": "5f9be45fb1715c3763281f3b866c0185a23545089ff20cb591dc9bccd4529e11", "bytes": 86168928},
        "libggml.so.1.3.0": {"sha256": "3057b355c06a8895ecfa8a71be3a1fe7458da054cf43322a905077ca73d39803", "bytes": 56208},
        "libllama-common.so.1.2.0": {"sha256": "78764b650f3ce1b1ccc135b57d05fce6e25d605ac110e02d16ccc177df8681dc", "bytes": 7301128},
        "libllama-server-impl.so": {"sha256": "dc28c268998255a1723661ce68652bbc50d87b7ff2c8f4370bb4d9ec45511e51", "bytes": 8298304},
        "libllama.so.1.2.0": {"sha256": "319626b0559b1d37cd1f03b803492d61a57048973cf69f010b0adef00f92c8ff", "bytes": 6383304},
        "libmtmd.so.1.2.0": {"sha256": "99e21b700259d206bc77a00a5616f67c05049479bda6c2bb92b4ce6e2da824d9", "bytes": 3620192},
        "llama-server": {"sha256": "128ba28a9215e4ad1107bbfbc1441e226cf9f9419a8147bd8262bd3dd225702a", "bytes": 17888},
    },
    "links": {
        "libggml-base.so": "libggml-base.so.1.3.0",
        "libggml-base.so.1": "libggml-base.so.1.3.0",
        "libggml-cpu.so": "libggml-cpu.so.1.3.0",
        "libggml-cpu.so.1": "libggml-cpu.so.1.3.0",
        "libggml-cuda.so": "libggml-cuda.so.1.3.0",
        "libggml-cuda.so.1": "libggml-cuda.so.1.3.0",
        "libggml.so": "libggml.so.1.3.0",
        "libggml.so.1": "libggml.so.1.3.0",
        "libllama-common.so": "libllama-common.so.1.2.0",
        "libllama-common.so.1": "libllama-common.so.1.2.0",
        "libllama.so": "libllama.so.1.2.0",
        "libllama.so.1": "libllama.so.1.2.0",
        "libmtmd.so": "libmtmd.so.1.2.0",
        "libmtmd.so.1": "libmtmd.so.1.2.0",
    },
}
WEIGHTS = (".gguf", ".safetensors", ".bin", ".pt", ".pth")
DOES_NOT_FIT = 3


class Unfit(Exception):
    """The cache cannot be used here, and why."""


def run(cmd, env=None, timeout=60):
    try:
        p = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=timeout, env=env)
        return p.returncode, p.stdout + p.stderr
    except (OSError, subprocess.TimeoutExpired) as err:
        return 1, str(err)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def machine():
    """What a compiled CUDA program depends on. Values that cannot be read are None."""
    facts = {"machine": os.uname().machine if hasattr(os, "uname") else "unknown", "glibc": None, "cuda": None, "gpuArchitectures": [], "gpus": []}
    m = re.search(r"(\d+\.\d+)\s*$", (run(["ldd", "--version"])[1].splitlines() or [""])[0])
    facts["glibc"] = m.group(1) if m else None
    m = re.search(r"CUDA Version:\s*(\d+\.\d+)", run(["nvidia-smi"])[1])
    facts["cuda"] = m.group(1) if m else None
    code, text = run(["nvidia-smi", "--query-gpu=name,compute_cap", "--format=csv,noheader"])
    if code == 0:
        rows = [line.rsplit(",", 1) for line in text.splitlines() if "," in line]
        facts["gpus"] = [r[0].strip() for r in rows]
        facts["gpuArchitectures"] = sorted({r[1].strip().replace(".", "") for r in rows})
    return facts


def linked_libraries(binary, env=None):
    """Returns ({name: path}, [missing names]) as the system's own loader sees them."""
    found, missing = {}, []
    for line in run(["ldd", binary], env)[1].splitlines():
        m = re.match(r"\s*(\S+) => (?:(not found)|(/\S+))", line)
        if m and m.group(2):
            missing.append(m.group(1))
        elif m:
            found[m.group(1)] = m.group(3)
    return found, missing


def cmake_cache(build):
    wanted = ("GGML_CUDA", "GGML_CUDA_NO_VMM", "CMAKE_CUDA_ARCHITECTURES", "GGML_NATIVE", "CMAKE_BUILD_TYPE", "CMAKE_CUDA_COMPILER_VERSION")
    values = {}
    for file in [build / "CMakeCache.txt", *build.glob("CMakeFiles/*/CMakeCUDACompiler.cmake")]:
        if file.is_file():
            for key, value in re.findall(r"^(?:set\()?([A-Z_]+)(?::\w+=| \")([^\"\n]*)", file.read_text("utf-8", "replace"), re.M):
                if key in wanted and value:
                    values[key] = value
    return values


def create(build, out, revision=None):
    build, out = Path(build).resolve(), Path(out)
    server = next((p for p in [build / "bin" / "llama-server", *build.rglob("llama-server")] if p.is_file()), None)
    if not server:
        raise SystemExit("No compiled llama-server was found under %s." % build)
    libraries, missing = linked_libraries(server)
    if missing:
        raise SystemExit("This build does not run here; missing: " + ", ".join(missing))
    # The build's own libraries go in, including backends it loads by name. System and CUDA libraries belong to the machine.
    named = {server.name: server.resolve()}
    named.update({name: Path(path).resolve() for name, path in libraries.items() if Path(path).resolve().is_relative_to(build)})
    named.update({path.name: path.resolve() for path in server.parent.glob("lib*.so*")})
    files = {path.name: path for path in named.values()}
    links = {name: path.name for name, path in named.items() if name != path.name}
    if revision is None:
        code, text = run(["git", "-C", build, "rev-parse", "HEAD"])
        revision = text.strip() if code == 0 else None
    here, options = machine(), cmake_cache(build)
    meta = {
        "format": FORMAT,
        "revision": revision,
        "versionText": run([server, "--version"])[1].strip()[:400],
        "cmake": options,
        "builtFor": {
            "machine": here["machine"], "glibc": here["glibc"], "cuda": options.get("CMAKE_CUDA_COMPILER_VERSION") or here["cuda"],
            "gpuArchitectures": sorted(re.findall(r"\d{2,3}", options.get("CMAKE_CUDA_ARCHITECTURES", ""))) or here["gpuArchitectures"],
            "cpuNative": options.get("GGML_NATIVE") == "ON", "cpu": cpu_name(),
        },
        "needsFromSystem": sorted(n for n in libraries if n not in named),
        "files": {n: {"sha256": sha256(p), "bytes": p.stat().st_size} for n, p in sorted(files.items())},
        "links": links,
    }
    out.mkdir(parents=True, exist_ok=True)
    archive = out / NAME
    with tempfile.TemporaryDirectory() as tmp:
        info = Path(tmp) / "relay-cache.json"
        info.write_text(json.dumps(meta, indent=2), "utf-8")
        with tarfile.open(archive, "w:gz", compresslevel=6) as tar:
            tar.add(info, "relay-cache.json")
            for name, path in sorted(files.items()):
                tar.add(path, name)
    (out / (NAME + ".sha256")).write_text("%s  %s\n" % (sha256(archive), NAME), "utf-8")
    print("Saved %s (%.0f MB, %d files)" % (archive, archive.stat().st_size / 1e6, len(files)))
    return archive


def cpu_name():
    try:
        m = re.search(r"model name\s*:\s*(.+)", Path("/proc/cpuinfo").read_text())
        return m.group(1).strip() if m else None
    except OSError:
        return None


def find_cache():
    """Finds the archive, or the folder Kaggle makes when it unpacks an uploaded archive."""
    for root in (Path("/kaggle/working"), Path("/kaggle/input")):
        if root.is_dir():
            found = sorted(root.rglob("relay-llama*.tar.gz")) or sorted(p.parent for p in root.rglob("llama-server") if p.is_file())
            if found:
                return found[0]
    return None


def version(text):
    return tuple(int(x) for x in re.findall(r"\d+", text)[:2])


def why_unfit(built, here):
    """Compares the machine that built the archive with this one. Unknown values count as a mismatch."""
    why = []
    if built["machine"] != here["machine"]:
        why.append("built for %s, this is %s" % (built["machine"], here["machine"]))
    if not here["cuda"]:
        why.append("no NVIDIA GPU driver is visible; choose the GPU T4 x2 accelerator")
    elif built["cuda"] and version(here["cuda"])[0] < version(built["cuda"])[0]:
        why.append("built with CUDA %s, the driver supports up to %s" % (built["cuda"], here["cuda"]))
    if built["glibc"] and (not here["glibc"] or version(here["glibc"]) < version(built["glibc"])):
        why.append("needs glibc %s, found %s" % (built["glibc"], here["glibc"]))
    absent = [a for a in here["gpuArchitectures"] if a not in built["gpuArchitectures"]]
    if absent:
        why.append("compiled for GPU architecture %s, this GPU is %s" % ("/".join(built["gpuArchitectures"]) or "unknown", "/".join(absent)))
    if built.get("cpuNative") and built.get("cpu") != cpu_name():
        print("Note: compiled on %s, running on %s. The start check below decides." % (built.get("cpu"), cpu_name()))
    return why


def check_manifest(meta):
    if meta.get("format") != FORMAT or "llama-server" not in meta.get("files", {}):
        raise Unfit("the cache has an unknown format")
    for name in [*meta["files"], *meta.get("links", {})]:
        if PurePosixPath(name).name != name or "\\" in name or name in (".", "..") or name.lower().endswith(WEIGHTS):
            raise Unfit("unexpected file name %r" % name)
    if any(target not in meta["files"] for target in meta.get("links", {}).values()):
        raise Unfit("a library link points outside the cache")
    return meta


def unpack(source, to):
    """Copies only the files the manifest names, checks every one, and recreates links and permissions."""
    if source.is_dir():
        described = source / "relay-cache.json"
        meta = check_manifest(json.loads(described.read_text("utf-8")) if described.is_file() else FIRST_BUILD)
        opened = {name: (lambda name=name: open(source / name, "rb")) for name in meta["files"] if (source / name).is_file()}
        copy_checked(meta, opened, to)
        return meta
    with tarfile.open(source, "r:gz") as tar:
        members = {m.name: m for m in tar.getmembers()}
        folder = ""
        if "relay-cache.json" in members and members["relay-cache.json"].isfile():
            meta = check_manifest(json.loads(tar.extractfile(members["relay-cache.json"]).read().decode("utf-8")))
        else:
            meta, folder = FIRST_BUILD, "bin/"
        known = {folder + n for n in [*meta["files"], *meta.get("links", {})]} | {"relay-cache.json", folder.rstrip("/")}
        extra = sorted(set(members) - known)
        if extra:
            raise Unfit("the archive contains files its list does not name: " + ", ".join(extra[:3]))
        opened = {n: (lambda n=n: tar.extractfile(members[folder + n])) for n in meta["files"] if folder + n in members and members[folder + n].isfile()}
        copy_checked(meta, opened, to)
        return meta


def copy_checked(meta, opened, to):
    for name, want in meta["files"].items():
        if name not in opened:
            raise Unfit("missing file %s" % name)
        with opened[name]() as src, open(to / name, "wb") as dst:
            shutil.copyfileobj(src, dst)
        if sha256(to / name) != want["sha256"]:
            raise Unfit("%s is damaged (checksum differs)" % name)
        os.chmod(to / name, 0o755)  # Kaggle inputs lose the executable bit
    for name, target in meta.get("links", {}).items():
        try:
            os.symlink(target, to / name)
        except OSError:
            shutil.copyfile(to / target, to / name)


def library_env(folder):
    old = os.environ.get("LD_LIBRARY_PATH")
    return dict(os.environ, LD_LIBRARY_PATH=str(folder) + (os.pathsep + old if old else ""))


def restore(archive=None, to="/tmp/relay-llama"):
    archive, to = Path(archive) if archive else find_cache(), Path(to)
    if not archive or not archive.exists():
        raise Unfit("no saved llama-server was found in /kaggle/input or /kaggle/working")
    digest = archive.with_name(archive.name + ".sha256")
    if digest.is_file() and digest.read_text("utf-8").split()[0] != sha256(archive):
        raise Unfit("the archive is damaged (checksum differs)")
    to.parent.mkdir(parents=True, exist_ok=True)
    fresh = Path(tempfile.mkdtemp(prefix=to.name + "-", dir=to.parent))
    try:
        meta = unpack(archive, fresh)
        why = why_unfit(meta["builtFor"], machine())
        env = library_env(fresh)
        missing = linked_libraries(fresh / "llama-server", env)[1]
        if missing:
            why.append("missing libraries: " + ", ".join(missing))
        if why:
            raise Unfit("; ".join(why))
        code, text = run([fresh / "llama-server", "--version"], env)
        if code != 0:
            raise Unfit("llama-server does not start: " + text.strip()[-300:])
        code, text = run([fresh / "llama-server", "--list-devices"], env)
        if code != 0 or "CUDA" not in text:
            raise Unfit("llama-server starts but sees no CUDA device: " + text.strip()[-300:])
        # Only a folder this script made before is replaced.
        if to.exists():
            if not (to / "relay-cache.json").is_file():
                raise SystemExit("%s exists and is not a restored cache. Choose another --to." % to)
            shutil.rmtree(to)
        (fresh / "relay-cache.json").write_text(json.dumps(meta, indent=2), "utf-8")
        fresh.rename(to)
        return to / "llama-server"
    finally:
        shutil.rmtree(fresh, ignore_errors=True)


def start(server, model, port=8080, ctx=16384, alias="qwen3-32b", wait=420, log="/tmp/relay-llama-server.log"):
    """Starts the server for this notebook only (127.0.0.1) and returns once it has answered a question."""
    server, model = Path(server), Path(model)
    if not model.is_file():
        raise SystemExit("The model file %s does not exist." % model)
    cmd = [server, "-m", model, "--alias", alias, "--host", "127.0.0.1", "--port", port, "-ngl", 99, "-c", ctx, "--parallel", 1]
    env = library_env(server.parent)
    if env.get("RELAY_BRAIN_API_KEY"):
        env["LLAMA_API_KEY"] = env["RELAY_BRAIN_API_KEY"]  # by environment, so it is not visible in the process list
    base = "http://127.0.0.1:%d" % port
    with open(log, "ab") as out:
        process = subprocess.Popen([str(c) for c in cmd], stdout=out, stderr=out, env=env, start_new_session=True)
    tail = lambda: Path(log).read_text("utf-8", "replace")[-1500:]
    deadline = time.monotonic() + wait
    while True:
        if process.poll() is not None:
            raise SystemExit("llama-server stopped with code %s:\n%s" % (process.returncode, tail()))
        try:
            with urllib.request.urlopen(base + "/health", timeout=3) as res:
                if res.status == 200:
                    break
        except OSError:
            pass
        if time.monotonic() > deadline:
            process.terminate()
            raise SystemExit("llama-server was not ready after %d s:\n%s" % (wait, tail()))
        time.sleep(2)
    body = {"model": alias, "max_tokens": 20, "temperature": 0, "chat_template_kwargs": {"enable_thinking": False}, "messages": [{"role": "user", "content": "Reply with the word ready."}]}
    headers = {"content-type": "application/json"}
    if env.get("LLAMA_API_KEY"):
        headers["authorization"] = "Bearer " + env["LLAMA_API_KEY"]
    try:
        with urllib.request.urlopen(urllib.request.Request(base + "/v1/chat/completions", json.dumps(body).encode(), headers), timeout=120) as res:
            answer = json.loads(res.read())["choices"][0]["message"]["content"]
        if not answer.strip():
            raise ValueError("empty answer")
    except (OSError, ValueError, KeyError) as err:
        process.terminate()
        raise SystemExit("llama-server is up but did not answer a test question: %s\n%s" % (err, tail()))
    print("llama-server answers at %s/v1 as %s (process %d, log %s)" % (base, alias, process.pid, log))
    return process


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True)
    c = sub.add_parser("create")
    c.add_argument("--build", required=True)
    c.add_argument("--revision")
    c.add_argument("--out", default="/kaggle/working")
    r = sub.add_parser("restore")
    r.add_argument("--archive")
    r.add_argument("--to", default="/tmp/relay-llama")
    s = sub.add_parser("start")
    s.add_argument("--server", required=True)
    s.add_argument("--model", required=True)
    s.add_argument("--port", type=int, default=8080)
    s.add_argument("--ctx", type=int, default=16384)
    a = p.parse_args(argv)
    if a.command == "create":
        create(a.build, a.out, a.revision)
    elif a.command == "start":
        start(a.server, a.model, a.port, a.ctx)
    else:
        try:
            print(restore(a.archive, a.to))
        except Unfit as why:
            print("Cache not usable: %s. A rebuild is necessary." % why, file=sys.stderr)
            return DOES_NOT_FIT
    return 0


if __name__ == "__main__":
    sys.exit(main())
