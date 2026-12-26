"""Facts of Python source, printed as JSON lines.

Reads `{"id", "text"}` lines on stdin and parses each text with `ast`. Nothing
is imported or executed from the text: `ast.parse` builds a tree and stops.
Run with `python3 -I -S` so that no site packages or user files are loaded.
"""
import ast
import io
import json
import re
import sys
import tokenize

VERBS = {"get", "post", "put", "patch", "delete", "head", "options"}
CITE = re.compile(r"\bD([1-9]\d{1,4})\b")
PATHISH = re.compile(r"^(?:\.{0,2}/)?(?:[\w@.-]+/)*[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|py|sql|md|json|toml|ya?ml|sh)$")
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
HOLE = "\u0001"


def text_of(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(v.value if isinstance(v, ast.Constant) else HOLE for v in node.values)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = text_of(node.left), text_of(node.right)
        return None if left is None and right is None else (left or HOLE) + (right or HOLE)
    return None


class File:
    def __init__(self, text):
        self.text = text
        self.starts = [0]
        self.bytes = text.encode("utf-8", "surrogatepass")
        for line in self.bytes.split(b"\n"):
            self.starts.append(self.starts[-1] + len(line) + 1)
        self.symbols, self.seen = [], {}
        self.imports, self.exports, self.uses = [], [], []
        self.routers, self.routes, self.mounts = [], [], []
        self.strings, self.paths, self.cites = [], [], []
        self.dynamic = 0
        self.module = {}
        self.router_keys = {}

    def span(self, node, last=None):
        last = last or node
        return [node.lineno, last.end_lineno, self.starts[node.lineno - 1] + node.col_offset, self.starts[last.end_lineno - 1] + last.end_col_offset]

    def add(self, name, q, kind, node, exported):
        count = self.seen[q] = self.seen.get(q, 0) + 1
        self.symbols.append({"name": name, "q": q if count == 1 else f"{q}~{count}", "kind": kind, "exported": exported, "span": self.span(node)})
        return len(self.symbols) - 1

    def imported(self, node):
        """Local name -> target, for one import statement."""
        out = {}
        if isinstance(node, ast.Import):
            for alias in node.names:
                self.imports.append({"specifier": alias.name, "how": "static", "span": self.span(node)})
                imp = len(self.imports) - 1
                if alias.asname:
                    out[alias.asname] = {"imp": imp, "name": "*"}
                else:
                    # `import a.b` binds `a`; later segments are members of the package.
                    out[alias.name.split(".")[0]] = {"imp": imp, "name": "*", "skip": alias.name.count(".")}
        else:
            self.imports.append({"specifier": "." * node.level + (node.module or ""), "how": "static", "span": self.span(node)})
            imp = len(self.imports) - 1
            for alias in node.names:
                if alias.name == "*":
                    self.exports.append({"name": "*", "star": imp})
                else:
                    out[alias.asname or alias.name] = {"imp": imp, "name": alias.name}
        return out


def names_bound(body):
    """Names a function body assigns, without looking inside nested scopes."""
    out = set()

    def visit(node):
        if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
            out.add(node.name)
            return
        if isinstance(node, ast.Lambda):
            return
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            out.add(node.id)
        if isinstance(node, ast.ExceptHandler) and node.name:
            out.add(node.name)
        for child in ast.iter_child_nodes(node):
            visit(child)

    for statement in body:
        visit(statement)
    return out


class Walk:
    def __init__(self, file):
        self.f = file

    def run(self, tree):
        f = self.f
        declared = {}
        top = list(tree.body)
        # Definitions under a top-level `if` or `try` are module names too.
        flat = []
        while top:
            node = top.pop(0)
            flat.append(node)
            if isinstance(node, (ast.If, ast.Try)):
                top = [s for block in (getattr(node, "body", []), getattr(node, "orelse", []), getattr(node, "finalbody", [])) for s in block] + [s for h in getattr(node, "handlers", []) for s in h.body] + top
        for node in flat:
            self.declare(node, None, declared, f.module)
        for name, target in list(f.module.items()):
            f.exports.append({"name": name, "target": {k: v for k, v in target.items() if k != "skip"}})
        self.declared = declared
        for node in tree.body:
            self.visit(node, -1, [f.module], None)

    def declare(self, node, q, declared, scope):
        f = self.f
        full = lambda name: f"{q}.{name}" if q else name
        if isinstance(node, FUNCTIONS):
            index = f.add(node.name, full(node.name), "method" if q and scope is None else "function", node, q is None and not node.name.startswith("_"))
            declared[node] = index
            if scope is not None:
                scope[node.name] = {"local": index}
            for child in ast.walk(node):
                if child is not node and isinstance(child, FUNCTIONS) and child not in declared and self.owner(node, child):
                    self.declare(child, full(node.name), declared, {})
        elif isinstance(node, ast.ClassDef):
            index = f.add(node.name, full(node.name), "class", node, q is None and not node.name.startswith("_"))
            f.symbols[index]["closed"] = True
            declared[node] = index
            if scope is not None:
                scope[node.name] = {"local": index}
            for child in node.body:
                if isinstance(child, FUNCTIONS + (ast.ClassDef,)):
                    self.declare(child, full(node.name), declared, None)
                elif isinstance(child, (ast.Assign, ast.AnnAssign)):
                    for target in child.targets if isinstance(child, ast.Assign) else [child.target]:
                        if isinstance(target, ast.Name):
                            f.add(target.id, f"{full(node.name)}.{target.id}", "property", child, False)
        elif q is None and isinstance(node, (ast.Assign, ast.AnnAssign)):
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                for name in [target] if isinstance(target, ast.Name) else getattr(target, "elts", []):
                    if isinstance(name, ast.Name) and name.id not in scope:
                        index = f.add(name.id, name.id, "variable", node, not name.id.startswith("_"))
                        scope[name.id] = {"local": index}
                        declared.setdefault(node, index)
        elif q is None and isinstance(node, (ast.Import, ast.ImportFrom)):
            scope.update(f.imported(node))
            declared[node] = -1

    @staticmethod
    def owner(outer, inner):
        """Whether `inner` is defined directly in `outer`, not in a function between them."""
        stack = list(ast.iter_child_nodes(outer))
        while stack:
            node = stack.pop()
            if node is inner:
                return True
            if not isinstance(node, FUNCTIONS + (ast.Lambda, ast.ClassDef)):
                stack.extend(ast.iter_child_nodes(node))
        return False

    def resolve(self, node, scopes, cls):
        """A dotted name -> target."""
        members = []
        while isinstance(node, ast.Attribute):
            members.insert(0, node.attr)
            node = node.value
        if not isinstance(node, ast.Name):
            return None
        if node.id in ("self", "cls") and cls is not None and members:
            return {"local": cls, "members": members}
        for scope in reversed(scopes):
            if node.id in scope:
                target = scope[node.id]
                if target is None:
                    return None
                target = dict(target)
                members = members[target.pop("skip", 0):]
                return {**target, "members": members} if members else target
        return None

    def visit(self, node, by, scopes, cls):
        f = self.f
        index = self.declared.get(node)
        if isinstance(node, FUNCTIONS + (ast.Lambda,)):
            for decorator in getattr(node, "decorator_list", []):
                self.decorator(decorator, node, by, scopes, cls)
            arguments = node.args
            for default in arguments.defaults + [d for d in arguments.kw_defaults if d]:
                self.visit(default, index if index is not None else by, scopes, cls)
            args = arguments.posonlyargs + arguments.args + arguments.kwonlyargs + [a for a in (arguments.vararg, arguments.kwarg) if a]
            for arg in args:
                if arg.annotation:
                    self.visit(arg.annotation, index if index is not None else by, scopes, cls)
            if getattr(node, "returns", None):
                self.visit(node.returns, index if index is not None else by, scopes, cls)
            body = node.body if isinstance(node.body, list) else [node.body]
            local = {name: None for name in names_bound(body)}
            local.update({a.arg: None for a in args})
            for child in body:
                for inner in ast.walk(child) if not isinstance(child, FUNCTIONS) else [child]:
                    if inner in self.declared and isinstance(inner, FUNCTIONS) and self.declared[inner] >= 0:
                        local[inner.name] = {"local": self.declared[inner]}
            for child in body:
                self.visit(child, index if index is not None else by, scopes + [local], cls)
            return
        if isinstance(node, ast.ClassDef):
            for decorator in node.decorator_list:
                self.visit(decorator, by, scopes, cls)
            for base in node.bases:
                target = self.resolve(base, scopes, cls)
                if target:
                    f.uses.append({"kind": "extends", "by": index if index is not None else by, "target": target, "label": ast.unparse(base), "span": f.span(base)})
                else:
                    self.visit(base, by, scopes, cls)
            for child in node.body:
                self.visit(child, index if index is not None else by, scopes, index)
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            if index != -1:
                scopes[-1].update(f.imported(node))
            return
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and by == -1 and index is not None:
            by = index
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
            self.router(node, by)
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            return  # A docstring.
        if isinstance(node, ast.Call):
            self.call(node, by, scopes, cls)
            return
        text = text_of(node)
        if text is not None:
            span = f.span(node)
            # Where the text starts, when the source spells it out unescaped in one literal.
            at = f.bytes.find(text.encode("utf-8", "surrogatepass"), span[2], span[3]) if isinstance(node, ast.Constant) else -1
            f.strings.append({"text": text, "by": by, "span": span, "at": at})
            if PATHISH.match(text) and len(text) < 300:
                f.paths.append({"text": text, "by": by, "span": f.span(node)})
        if isinstance(node, (ast.Attribute, ast.Name)) and isinstance(node.ctx, ast.Load):
            target = self.resolve(node, scopes, cls)
            if target:
                f.uses.append({"kind": "references", "by": by, "target": target, "label": ast.unparse(node)[:120], "span": f.span(node)})
                return
        for child in ast.iter_child_nodes(node):
            self.visit(child, by, scopes, cls)

    def router(self, node, by):
        call = node.value
        name = call.func.id if isinstance(call.func, ast.Name) else getattr(call.func, "attr", None)
        target = node.targets[0] if isinstance(node, ast.Assign) else node.target
        if name in ("APIRouter", "FastAPI") and isinstance(target, ast.Name):
            prefix = next((text_of(k.value) for k in call.keywords if k.arg == "prefix"), None) or ""
            key = target.id
            if self.f.module.get(key, {}).get("local") is None or by >= 0 and self.declared.get(node) != by:
                key = self.f.symbols[self.f.add(target.id, target.id, "router", node, False)]["q"]
            self.f.routers.append({"key": key, "framework": "fastapi", "prefix": prefix, "span": self.f.span(node)})
            self.f.router_keys[target.id] = key

    def decorator(self, node, function, by, scopes, cls):
        func = node.func if isinstance(node, ast.Call) else None
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in self.f.router_keys and (func.attr in VERBS or func.attr == "api_route"):
            path = text_of(node.args[0]) if node.args else next((text_of(k.value) for k in node.keywords if k.arg == "path"), None)
            methods = [func.attr.upper()]
            if func.attr == "api_route":
                listed = next((k.value for k in node.keywords if k.arg == "methods"), None)
                methods = [text_of(e) or "?" for e in getattr(listed, "elts", [])] or ["GET"]
            for method in methods:
                known = None if path is None or HOLE in path else path
                label = f"{method} {known if known is not None else '?'}"
                symbol = self.f.add(label, f"route:{label}", "route", node, False)
                self.f.routes.append({"router": {"key": self.f.router_keys[func.value.id]}, "method": method, "path": known, "symbol": symbol, "handlers": [{"local": self.declared[function]}] if function in self.declared else [], "span": self.f.span(node)})
        self.visit(node, by, scopes, cls)

    def call(self, node, by, scopes, cls):
        f = self.f
        target = self.resolve(node.func, scopes, cls)
        label = ast.unparse(node.func)[:120]
        if target:
            f.uses.append({"kind": "calls", "by": by, "target": target, "label": label, "span": f.span(node)})
        else:
            f.dynamic += 0 if isinstance(node.func, ast.Name) else 1
            self.visit(node.func, by, scopes, cls)
        if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.attr in ("include_router", "mount") and node.func.value.id in f.router_keys:
            child = next((a for a in node.args if text_of(a) is None), None) or next((k.value for k in node.keywords if k.arg == "router"), None)
            path = next((text_of(k.value) for k in node.keywords if k.arg == "prefix"), None) if node.func.attr == "include_router" else (text_of(node.args[0]) if node.args else None)
            found = self.resolve(child, scopes, cls) if child is not None else None
            if found:
                f.mounts.append({"parent": {"key": f.router_keys[node.func.value.id]}, "path": path or "", "child": {"key": f.router_keys[child.id]} if isinstance(child, ast.Name) and child.id in f.router_keys else {"target": found}, "span": f.span(node)})
        for child in node.args + [k.value for k in node.keywords]:
            self.visit(child, by, scopes, cls)


def facts(text):
    f = File(text)
    problems = []
    try:
        tree = ast.parse(text)
        Walk(f).run(tree)
    except (SyntaxError, ValueError) as error:
        line = min(max(getattr(error, "lineno", 1) or 1, 1), len(f.starts) - 1)
        problems.append({"code": "syntax-error", "span": [line, line, f.starts[line - 1], f.starts[line - 1]], "detail": type(error).__name__})
    except RecursionError:
        problems.append({"code": "too-deep", "span": [1, 1, 0, 0], "detail": "RecursionError"})
    seen = set()
    if CITE.search(text):
        try:
            for token in tokenize.generate_tokens(io.StringIO(text).readline):
                if token.type != tokenize.COMMENT and not (token.type == tokenize.STRING and token.string[:3] in ('"""', "'''")):
                    continue
                for match in CITE.finditer(token.string):
                    if match[0] in seen:
                        continue
                    seen.add(match[0])
                    before = token.string[:match.start()]
                    line = token.start[0] + before.count("\n")
                    prefix = before.rsplit("\n", 1)[-1] if "\n" in before else token.line[:token.start[1]] + before
                    start = f.starts[line - 1] + len(prefix.encode())
                    f.cites.append({"id": match[0], "span": [line, line, start, start + len(match[0])]})
        except (tokenize.TokenError, IndentationError, SyntaxError):
            pass
    return {"symbols": f.symbols, "imports": f.imports, "exports": f.exports, "uses": f.uses, "routers": f.routers, "routes": f.routes,
            "mounts": f.mounts, "paths": f.paths, "cites": f.cites, "dynamicCalls": f.dynamic, "problems": problems, "strings": f.strings}


if __name__ == "__main__":
    for line in sys.stdin.buffer:
        item = json.loads(line)
        print(json.dumps({"id": item["id"], "facts": facts(item["text"])}, separators=(",", ":")), flush=True)
