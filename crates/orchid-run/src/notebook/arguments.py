def _orchid_arguments(expr):
    # What the function `expr` names takes: each parameter's name, kind, the
    # values it allows (a `Literal`, a bool, a numpydoc `{...}`) and its
    # default, printed as JSON. `expr`, a dotted name, is looked up by
    # attribute, never called.
    import builtins, enum, inspect, json, re, types, typing

    ns = get_ipython().user_ns

    def by_name(expr):
        parts = expr.split(".")
        obj = ns[parts[0]] if parts[0] in ns else getattr(builtins, parts[0])
        for part in parts[1:]:
            obj = getattr(obj, part)
        return obj

    def quoted(s):
        return json.dumps(s, ensure_ascii=False)

    def literal(text):
        # A value written in an annotation or a docstring, as code; None if it isn't one.
        text = text.strip()
        m = re.fullmatch(r"""'([^'"\\]*)'|"([^'"\\]*)\"""", text)
        if m:
            return quoted(m.group(1) if m.group(1) is not None else m.group(2))
        if re.fullmatch(r"-?\d+(\.\d+)?|True|False|None", text):
            return text
        return None

    def written(items):
        out = [literal(x) for x in items.split(",")]
        return [x for x in out if x] if all(out) or sum(map(bool, out)) >= 2 else []

    def allowed(a, depth=0):
        if depth > 6:
            return []
        if isinstance(a, str):
            m = re.search(r"Literal\[(.*)\]", a)
            if m:
                return written(m.group(1))
            return ["True", "False"] if a == "bool" else []
        if a is bool:
            return ["True", "False"]
        if a is type(None):
            return ["None"]
        if isinstance(a, type) and issubclass(a, enum.Enum) and issubclass(a, str):
            return [quoted(m.value) for m in list(a)[:20]]
        value = getattr(a, "__value__", None)
        if value is not None and type(a).__name__ == "TypeAliasType":
            return allowed(value, depth + 1)
        origin, args = typing.get_origin(a), typing.get_args(a)
        if origin is typing.Literal:
            return [quoted(x) if isinstance(x, str) else repr(x) for x in args if isinstance(x, (str, int, float, bool, type(None)))]
        if origin is typing.Annotated:
            return allowed(args[0], depth + 1)
        if origin is typing.Union or origin is getattr(types, "UnionType", None):
            out = []
            for arg in args:
                for x in allowed(arg, depth + 1):
                    if x not in out:
                        out.append(x)
            # `str | None`: None alone isn't a choice.
            return [] if out == ["None"] else out
        return []

    def documented(doc, name):
        # numpydoc: `how : {'left', 'right', 'inner'}, default 'inner'`.
        m = re.search(r"^[ \t]*(?:\w+\s*,\s*)*" + re.escape(name) + r"(?:\s*,\s*\w+)*\s*:\s*\{([^{}\n]*)\}", doc, re.M)
        return written(m.group(1)) if m else []

    try:
        sig = inspect.signature(by_name(expr))
    except Exception:
        print("null")
        return
    obj = by_name(expr)
    target = obj.__init__ if inspect.isclass(obj) else obj
    try:
        hints = typing.get_type_hints(target)
    except Exception:
        hints = {}
    scope = getattr(inspect.unwrap(target), "__globals__", {})
    doc = inspect.getdoc(obj) or ""
    kinds = {
        inspect.Parameter.POSITIONAL_ONLY: "positional",
        inspect.Parameter.POSITIONAL_OR_KEYWORD: "either",
        inspect.Parameter.VAR_POSITIONAL: "varargs",
        inspect.Parameter.KEYWORD_ONLY: "keyword",
        inspect.Parameter.VAR_KEYWORD: "varkw",
    }
    out = []
    for p in sig.parameters.values():
        a = hints.get(p.name, p.annotation)
        if isinstance(a, str):
            try:
                a = eval(a, dict(scope), {})
            except Exception:
                pass
        values = [] if a is inspect.Parameter.empty else allowed(a)
        if not values and doc:
            values = documented(doc, p.name)
        d = p.default
        default = None
        if d is not inspect.Parameter.empty and isinstance(d, (str, int, float, bool, type(None))):
            default = quoted(d) if isinstance(d, str) else repr(d)
        if not values and default in ("True", "False"):
            values = ["True", "False"]
        if default in values:
            values.remove(default)
            values.insert(0, default)
        out.append({"name": p.name, "kind": kinds[p.kind], "values": values, "default": default})
    print(json.dumps(out, ensure_ascii=False))
