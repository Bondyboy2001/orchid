def _orchid_magics():
    """Orchid's own cell magics.

    %%error [Name]: the cell is meant to fail (a book's example of a
    mistake). Its error shows as one plain line instead of a traceback and
    the cell counts as having run; one that runs without an error, or fails
    with another kind than Name, fails."""
    import importlib
    import io
    import os
    import sys

    from IPython.core.error import UsageError

    ip = get_ipython()

    # Jedi's parser cache is written in place, so a kernel stopped part-way
    # leaves a cut-off file that would fail every completion from then on. One
    # that can't be read counts as missing: the module is parsed and saved again.
    try:
        from parso import cache as parso_cache

        load_cached = parso_cache._load_from_file_system
    except (ImportError, AttributeError):
        pass
    else:

        def load_or_parse(*args, **kwargs):
            try:
                return load_cached(*args, **kwargs)
            except Exception:
                return None

        parso_cache._load_from_file_system = load_or_parse

    STEP_LIMIT = 10_000
    WALL_LIMIT = 3.0
    OUTPUT_LINES = 10
    OUTPUT_CHARS = 2000

    class _Capture(io.TextIOBase):
        """Captures up to OUTPUT_LINES of stdout from a %%error cell so a
        printing infinite loop neither floods the notebook nor stalls on I/O."""

        encoding = "utf-8"
        errors = "replace"

        def __init__(self):
            self.buf = []
            self.lines = 0
            self.chars = 0
            self.truncated = False

        def writable(self):
            return True

        def write(self, s):
            if not s or self.truncated:
                return len(s)
            for chunk in s.splitlines(keepends=True):
                if self.lines >= OUTPUT_LINES or self.chars >= OUTPUT_CHARS:
                    self.truncated = True
                    break
                left = OUTPUT_CHARS - self.chars
                if len(chunk) > left:
                    self.buf.append(chunk[:left])
                    self.chars += left
                    self.truncated = True
                    break
                self.buf.append(chunk)
                self.chars += len(chunk)
                if chunk.endswith(("\n", "\r")):
                    self.lines += 1
            return len(s)

        def flush(self):
            pass

        def text(self):
            return "".join(self.buf)

    def error(line, cell):
        import signal

        want = line.strip()
        cwd = os.path.join(os.getcwd(), "")
        steps = 0

        def trace(frame, event, arg):
            if event == "call":
                fn = frame.f_code.co_filename
                if fn == magic_file:
                    return None
                if frame.f_globals is ip.user_ns or fn.startswith(cwd):
                    return trace
                return None
            if event == "line":
                nonlocal steps
                steps += 1
                if steps > STEP_LIMIT:
                    raise TimeoutError(f"stopped after {STEP_LIMIT:,} steps")
            return trace

        magic_file = trace.__code__.co_filename
        # Kept quiet: run_cell's result holds whatever it would have shown.
        shown = ip.showtraceback, ip.showsyntaxerror
        ip.showtraceback = ip.showsyntaxerror = lambda *args, **kwargs: None
        capture = _Capture()
        orig_stdout = sys.stdout
        prev_trace = sys.gettrace()
        has_alarm = hasattr(signal, "SIGALRM") and hasattr(signal, "setitimer")
        prev_alarm = None
        if has_alarm:
            def on_alarm(signum, frame):
                raise TimeoutError(f"timed out after {WALL_LIMIT:g}s")

            prev_alarm = signal.signal(signal.SIGALRM, on_alarm)
            signal.setitimer(signal.ITIMER_REAL, WALL_LIMIT)
        sys.stdout = capture
        sys.settrace(trace)
        try:
            result = ip.run_cell(cell.lstrip(), store_history=False)
        finally:
            sys.settrace(prev_trace)
            sys.stdout = orig_stdout
            if has_alarm:
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, prev_alarm)
            ip.showtraceback, ip.showsyntaxerror = shown

        e = result.error_before_exec or result.error_in_exec
        if isinstance(e, KeyboardInterrupt):
            raise e
        if e is None:
            raise UsageError(f"expected {want or 'an error'}, but the cell ran without one")
        message = e.msg if isinstance(e, SyntaxError) else str(e)
        # Python's own private kinds (_IncompleteInputError) by their public one.
        kind = next(c.__name__ for c in type(e).__mro__ if not c.__name__.startswith("_"))
        said = f"{kind}: {message}" if message else kind
        if want and not any(c.__name__ == want for c in type(e).__mro__):
            raise UsageError(f"expected {want}, got {said}")
        out = capture.text()
        if out:
            sys.stdout.write(out)
            if not out.endswith("\n"):
                sys.stdout.write("\n")
            if capture.truncated:
                print("...")
        print(said)

    ip.register_magic_function(error, "cell", "error")

    def _open_url(url):
        import ssl
        import urllib.error
        import urllib.request

        req = urllib.request.Request(url, headers={"User-Agent": "Orchid/0.1"})
        try:
            return urllib.request.urlopen(req, timeout=30)
        except urllib.error.URLError as e:
            if not isinstance(e.reason, ssl.SSLCertVerificationError):
                raise UsageError(f"Could not download {url}: {e}") from e
            try:
                import certifi
            except ImportError:
                raise UsageError(f"Could not download {url}: {e}") from e
            try:
                ctx = ssl.create_default_context(cafile=certifi.where())
                return urllib.request.urlopen(req, timeout=30, context=ctx)
            except (urllib.error.URLError, OSError, TimeoutError) as e2:
                raise UsageError(f"Could not download {url}: {e2}") from e2
        except (OSError, TimeoutError) as e:
            raise UsageError(f"Could not download {url}: {e}") from e

    def _copy_chunks(dst, src):
        total = 0
        while chunk := src.read(65536):
            dst.write(chunk)
            total += len(chunk)
        return total

    def _fmt_size(n):
        if n < 1024:
            return f"{n} B"
        if n < 1024 * 1024:
            return f"{n / 1024:.1f} KB"
        return f"{n / (1024 * 1024):.1f} MB"

    def _write_atomic(filename, resp):
        import contextlib
        import tempfile

        parent = os.path.dirname(os.path.abspath(filename)) or "."
        os.makedirs(parent, exist_ok=True)
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(dir=parent, delete=False) as dst:
                tmp_path = dst.name
                written = _copy_chunks(dst, resp)
            os.replace(tmp_path, filename)
            return written
        except BaseException:
            if tmp_path is not None:
                with contextlib.suppress(OSError):
                    os.unlink(tmp_path)
            raise

    def _contained_path(raw_filename):
        filename = os.path.expanduser(raw_filename)
        if not os.path.splitext(filename)[1]:
            filename += ".py"
        if os.path.isabs(filename):
            raise UsageError(f"%%writefile path must be relative to the notebook folder: {raw_filename}")
        root = os.path.realpath(os.getcwd())
        target = os.path.realpath(os.path.join(root, filename))
        if os.path.commonpath([root, target]) != root:
            raise UsageError(f"%%writefile path escapes the notebook folder: {raw_filename}")
        return filename

    def _download_writefile(raw_filename, url, append):
        import urllib.error

        if len(raw_filename) >= 2 and raw_filename[0] == raw_filename[-1] and raw_filename[0] in ("'", '"'):
            raw_filename = raw_filename[1:-1]
        filename = _contained_path(raw_filename)
        existed = os.path.exists(filename)

        try:
            with _open_url(url) as resp:
                if append:
                    with open(filename, "ab") as dst:
                        written = _copy_chunks(dst, resp)
                else:
                    written = _write_atomic(filename, resp)
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            raise UsageError(f"Could not download {url}: {e}") from e

        action = "Appending to" if append else ("Overwriting" if existed else "Writing")
        print(f"{action} {filename} from {url} ({_fmt_size(written)})")

    def writefile(line, cell):
        """%%writefile name: a bare name is a module, name.py; a single URL body downloads it."""
        import shlex

        from IPython.core.magic_arguments import parse_argstring

        # IPython's own, never a wrapper registered by an earlier load.
        # Looked up here: the lookup imports IPython's OS magics, ≈4 ms of
        # every kernel start otherwise.
        original = ip.magics_manager.registry["OSMagics"].writefile
        args = parse_argstring(original, line)
        body = cell.strip()
        if body.startswith(("http://", "https://")) and not any(c.isspace() for c in body):
            _download_writefile(args.filename, body, args.append)
            return
        safe_name = _contained_path(args.filename)
        line = ("-a " if args.append else "") + shlex.quote(safe_name)
        return original(line, cell)

    ip.register_magic_function(writefile, "cell", "writefile")

    seen = {}
    last_mod_count = -1
    last_cwd = None

    def forget_rewritten_modules(info):
        """Re-running a cell redefines: once any module from the working
        folder changes on disk, every module from it is imported afresh on
        its next import (dependents too). The kernel writes no bytecode."""
        nonlocal last_mod_count, last_cwd

        cwd = os.getcwd()
        mod_count = len(sys.modules)
        if not seen and mod_count == last_mod_count and cwd == last_cwd:
            return

        here = os.path.join(cwd, "")
        local = {
            name: module.__file__
            for name, module in list(sys.modules.items())
            if (getattr(module, "__file__", None) or "").startswith(here)
        }
        stamps = {}
        for path in local.values():
            try:
                stat = os.stat(path)
                stamps[path] = stat.st_mtime_ns, stat.st_size
            except OSError:
                stamps[path] = None
        if any(path in seen and seen[path] != stamp for path, stamp in stamps.items()):
            for name in local:
                del sys.modules[name]
            importlib.invalidate_caches()
            stamps = {}
        seen.clear()
        seen.update(stamps)
        last_mod_count = len(sys.modules)
        last_cwd = cwd

    ip.events.register("pre_run_cell", forget_rewritten_modules)

    class _ShellExit(RuntimeError):
        """A bare `!cmd` exited non-zero: fail the cell without a Python traceback."""

        def _render_traceback_(self):
            return []

    orig_system = ip.system
    orig_var_expand = ip.var_expand
    orig_showtraceback = ip._showtraceback

    def _showtraceback(etype, evalue, stb):
        if isinstance(evalue, _ShellExit):
            sys.stdout.flush()
            sys.stderr.flush()
            ip._last_traceback = []
            return
        return orig_showtraceback(etype, evalue, stb)

    def system(cmd):
        def var_expand(s, depth=0, *args, **kwargs):
            return orig_var_expand(s, depth=depth + 2, *args, **kwargs)

        ip.user_ns["_exit_code"] = 0
        ip.var_expand = var_expand
        try:
            orig_system(cmd)
        finally:
            ip.var_expand = orig_var_expand
        code = ip.user_ns.get("_exit_code", 0)
        if code:
            raise _ShellExit(f"exit {code}")

    ip._showtraceback = _showtraceback
    ip.system = system

    def run_pytest(line, cell):
        """%%pytest [args]: run the cell's pytest tests against the notebook's live namespace."""
        import shlex
        import tempfile
        import types

        try:
            import pytest
        except ImportError as e:
            raise UsageError("pytest is not installed in this Python environment") from e

        mod = types.ModuleType("_orchid_pytest_ns")
        mod.__dict__.update(
            {k: v for k, v in ip.user_ns.items() if not k.startswith(("_", "test_"))}
        )
        sys.modules["_orchid_pytest_ns"] = mod

        extra = shlex.split(line) if line.strip() else []
        with tempfile.TemporaryDirectory() as td:
            test_file = os.path.join(td, "test_cell.py")
            header = "import pytest\nfrom _orchid_pytest_ns import *\n\n"
            with open(test_file, "w", encoding="utf-8") as f:
                f.write(header + cell)
            args = [
                "-q",
                "--no-header",
                "-W",
                "ignore::DeprecationWarning",
                "-p",
                "no:cacheprovider",
                *extra,
                test_file,
            ]
            try:
                rc = int(pytest.main(args))
            finally:
                sys.modules.pop("_orchid_pytest_ns", None)
                sys.modules.pop("test_cell", None)
        if rc:
            raise _ShellExit(f"exit {rc}")

    ip.register_magic_function(run_pytest, "cell", "pytest")

    # Subprocesses like `!pytest test_foo.py` should see `%%writefile` modules
    # in the notebook's working directory and skip third-party plugin noise.
    pp = os.environ.get("PYTHONPATH", "")
    parts = [p for p in pp.split(os.pathsep) if p]
    if "." not in parts:
        os.environ["PYTHONPATH"] = os.pathsep.join([".", *parts])
    os.environ.setdefault("PYTEST_ADDOPTS", "-W ignore::DeprecationWarning")


_orchid_magics()
del _orchid_magics
