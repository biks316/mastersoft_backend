// The script that runs inside a sandbox container. The backend uploads it for each run, and the
// container fetches it through a presigned URL. It needs only Python 3 and these env vars:
//   WORKSPACE_URL  presigned GET for workspace.json: { files: [{ path, content }] }
//   RESULT_URL     presigned PUT where the result JSON is written
// It writes the files, checks that every .py file compiles, installs requirements.txt, and runs
// pytest when test files exist, all under a time limit. It uploads one result:
// { exitCode, timedOut, durationMs, logs, error }. Logs are capped.
// Node projects are not supported yet: the runner reports that and exits with an error.
export const RUNNER_SCRIPT = String.raw`
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from glob import glob

WORK = os.environ.get("WORK_DIR", "/tmp/work")
TIME_LIMIT = 15 * 60
MAX_LOG_CHARS = 200000

logs = []
log_size = 0


def append(text):
    global log_size
    if log_size >= MAX_LOG_CHARS or not text:
        return
    chunk = text[: MAX_LOG_CHARS - log_size]
    logs.append(chunk)
    log_size += len(chunk)


def run(args, deadline):
    """Runs one command in WORK. Returns (exit code, timed out)."""
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": "/tmp",
        "CI": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PIP_NO_INPUT": "1",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
    }
    left = max(1, deadline - time.time())
    try:
        proc = subprocess.run(args, cwd=WORK, env=env, capture_output=True, text=True, timeout=left)
        append(proc.stdout + proc.stderr)
        return proc.returncode, False
    except subprocess.TimeoutExpired as err:
        append(err.stdout if isinstance(err.stdout, str) else "")
        append("\nstopped: time limit reached\n")
        return 1, True
    except OSError as err:
        append("failed to start " + args[0] + ": " + str(err) + "\n")
        return 1, False


def has_tests():
    return bool(glob(os.path.join(WORK, "**", "test_*.py"), recursive=True) or glob(os.path.join(WORK, "**", "*_test.py"), recursive=True))


def pytest_installed():
    probe = subprocess.run([sys.executable, "-c", "import pytest"], capture_output=True)
    return probe.returncode == 0


def main():
    started = time.time()
    deadline = started + TIME_LIMIT
    exit_code = 0
    timed_out = False
    error = None
    try:
        with urllib.request.urlopen(os.environ["WORKSPACE_URL"]) as res:
            body = json.load(res)
        files = body.get("files", [])
        shutil.rmtree(WORK, ignore_errors=True)
        os.makedirs(WORK)
        base = os.path.realpath(WORK)
        for item in files:
            target = os.path.realpath(os.path.join(WORK, item["path"]))
            if not target.startswith(base + os.sep):
                raise ValueError("unsafe path in workspace")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "w", encoding="utf-8") as fh:
                fh.write(str(item["content"]))
        append("wrote " + str(len(files)) + " files\n")

        if os.path.exists(os.path.join(WORK, "package.json")):
            append("Node projects are not supported by the sandbox yet.\n")
            exit_code = 1
        elif not glob(os.path.join(WORK, "**", "*.py"), recursive=True):
            append("no Python files, nothing to run\n")
        else:
            steps = [("compile", [sys.executable, "-m", "compileall", "-q", "."])]
            if os.path.exists(os.path.join(WORK, "requirements.txt")):
                steps.append(("pip install", [sys.executable, "-m", "pip", "install", "--user", "-q", "-r", "requirements.txt"]))
            if has_tests():
                if not pytest_installed():
                    steps.append(("pip install pytest", [sys.executable, "-m", "pip", "install", "--user", "-q", "pytest"]))
                steps.append(("pytest", [sys.executable, "-m", "pytest", "-q"]))
            for name, args in steps:
                code, timeout = run(args, deadline)
                append(name + " exited " + str(code) + "\n")
                if timeout:
                    timed_out = True
                if code != 0 or timeout:
                    exit_code = code or 1
                    break
    except Exception as err:
        exit_code = 1
        error = str(err) or "runner error"

    result = {
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": int((time.time() - started) * 1000),
        "logs": "".join(logs),
        "error": error,
    }
    req = urllib.request.Request(
        os.environ["RESULT_URL"],
        data=json.dumps(result).encode("utf-8"),
        method="PUT",
        headers={"content-type": "application/json"},
    )
    urllib.request.urlopen(req).close()


if __name__ == "__main__":
    main()
`;
