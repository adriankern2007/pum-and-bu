"""Translates the game's Metal shaders into WGSL, the shader language that runs on Windows (through WebGPU).

The Mac version and the Windows version share one set of shaders: Game/Assets/shaders/*.metal. Change those, then run

  python3 -I Windows/tools/metal2wgsl.py <folder with .metal files> <output file>

It understands just as much of Metal as our shaders use. The output is one JSON file. For every shader function that the
game starts (an "entry") it holds the WGSL source, with everything that function needs, and the list of its inputs.

How inputs are numbered: binding = number of the buffer in Metal, 32 + number of the texture, 96 + n for samplers, and
120 for the size of the grid a compute shader works on.

What is different in WGSL, and how it is handled here:
  - numbers never change their type by themselves, so every expression is given a type and conversions are written out
  - `a ? b : c` becomes select(c, b, a), or a real `if` when a branch calls one of our functions
  - packed structs in buffers are read as plain 32 bit words and unpacked by a small load function
  - arguments cannot be changed, so a changed one is copied first; `thread float &x` becomes a pointer
"""
import glob
import json
import os
import re
import sys

# Picture formats that compute shaders write. Metal leaves them to the program, WGSL wants to know.
STORAGE_FORMATS = {
    'makeFoam.out': 'rgba8unorm', 'pressFootprints.footprints': 'r32float', 'shadeCreases.out': 'rgba8unorm',
}
WORKGROUPS = {1: (64, 1, 1), 2: (8, 8, 1), 3: (4, 4, 4)}

RESERVED = set('''smooth from filter set active target final common meta pass patch shared self mod match module of
    move new null operator package precise precision ref register resource restrict signed sizeof static super
    this throw trait try type union unless use using varying virtual where with yield texture sampler buffer
    get goto handle interface layout macro mut namespace regardless require unsafe require instance storage uniform
    function private workgroup read write'''.split())
SCALARS = {'float': 'f32', 'int': 'i32', 'uint': 'u32', 'bool': 'bool'}
SUFFIX = {'float': 'f', 'int': 'i', 'uint': 'u'}


# ---------------------------------------------------------------- words
class Token:
    __slots__ = ('kind', 'text', 'before', 'after', 'line')

    def __init__(self, kind, text, line):
        self.kind, self.text, self.line = kind, text, line
        self.before, self.after = [], ''

    def __repr__(self):
        return f'{self.text}@{self.line}'


WORD = re.compile(r'''(?P<comment>//[^\n]*)|(?P<space>\s+)
    |(?P<number>0[xX][0-9a-fA-F]+[uU]?|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?[uUfFhH]?)
    |(?P<name>[A-Za-z_]\w*)
    |(?P<sign><<=|>>=|\[\[|->|::|\+\+|--|&&|\|\||[-+*/%&|^=<>!]=|<<|>>|[-+*/%&|^~!<>=?:;,.(){}\[\]])''', re.X)


def words(text, line=1):
    result, at, fresh, comments = [], 0, True, []
    while at < len(text):
        found = WORD.match(text, at)
        if not found:
            raise SyntaxError(f'line {line}: {text[at:at + 40]!r}')
        kind, piece = found.lastgroup, found.group()
        if kind == 'comment':
            if fresh or not result:
                comments.append(piece)
            else:
                result[-1].after = piece
        elif kind == 'space':
            fresh = fresh or '\n' in piece
        else:
            token = Token(kind, piece, line)
            token.before, comments = comments, []
            result.append(token)
            fresh = False
        line += piece.count('\n')
        at = found.end()
    return result


def preprocess(text):
    """takes out #include and friends, and puts in what #define stands for"""
    macros = {}

    def define(match):
        macros[match[1]] = ([a.strip() for a in match[2].split(',')], words(match[3].replace('\\\n', ' ')))
        return '\n' * match[0].count('\n')

    text = re.sub(r'^#define (\w+)\(([^)]*)\)((?:.*\\\n)*.*)$', define, text, flags=re.M)
    text = re.sub(r'^(#include.*|#undef.*|using namespace.*)$', '', text, flags=re.M)
    tokens, result, at = words(text), [], 0
    while at < len(tokens):
        token = tokens[at]
        if token.text in macros and tokens[at + 1].text == '(':
            names, body = macros[token.text]
            given, depth, at = [[]], 1, at + 2
            while True:
                piece = tokens[at]
                depth += (piece.text == '(') - (piece.text == ')')
                if not depth:
                    break
                if piece.text == ',' and depth == 1:
                    given.append([])
                else:
                    given[-1].append(piece)
                at += 1
            for piece in body:
                result.extend(given[names.index(piece.text)] if piece.text in names else [piece])
        else:
            result.append(token)
        at += 1
    return result


# ---------------------------------------------------------------- sentences
class Node:
    def __init__(self, kind, token, **more):
        self.kind, self.token = kind, token
        self.__dict__.update(more)


PRECEDENCE = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'],
              ['*', '/', '%']]
ASSIGN = {'=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='}
QUALIFIERS = {'const', 'constant', 'device', 'thread', 'threadgroup', 'constexpr', 'inline', 'static'}
BASIC = re.compile(r'^(packed_)?(float|half|int|uint|short|ushort|uchar|char|bool)([234](x[234])?)?$')


class Parser:
    def __init__(self, tokens):
        self.tokens, self.at = tokens, 0
        self.structs, self.functions, self.constants, self.samplers = {}, {}, {}, {}

    # ---- small helpers
    @property
    def now(self):
        return self.tokens[self.at]

    def peek(self, ahead=1):
        return self.tokens[self.at + ahead].text if self.at + ahead < len(self.tokens) else ''

    def take(self, text=None):
        token = self.now
        if text is not None and token.text != text:
            raise SyntaxError(f'line {token.line}: expected {text!r}, found {token.text!r}')
        self.at += 1
        return token

    def has(self, text):
        if self.at < len(self.tokens) and self.now.text == text:
            self.at += 1
            return True
        return False

    def is_type(self, text):
        return bool(BASIC.match(text)) or text in self.structs or text.startswith(('texture', 'depth2d')) or text in (
            'void', 'sampler', 'atomic_uint')

    def attributes(self):
        found = {}
        while self.has('[['):
            while not self.has(']'):
                name = self.take().text
                value = True
                if self.has('('):
                    value = int(self.take().text)
                    self.take(')')
                found[name] = value
                self.has(',')
            self.take(']')
        return found

    def type_name(self):
        """a type with its qualifiers -> (qualifiers, type)"""
        qualifiers = set()
        while self.now.text in QUALIFIERS:
            qualifiers.add(self.take().text)
        name = self.take().text
        if self.now.text == '<' and name.startswith(('texture', 'depth')):
            self.take('<')
            access = 'sample'
            self.take()
            if self.has(','):
                self.take('access')
                self.take('::')
                access = self.take().text
            self.take('>')
            name = ('texture', name, access)
        while self.now.text in ('const',):
            qualifiers.add(self.take().text)
        return qualifiers, name

    # ---- the file
    def file(self):
        while self.at < len(self.tokens):
            start = self.now
            if self.has('struct'):
                self.struct(start)
                continue
            role = self.take().text if self.now.text in ('kernel', 'vertex', 'fragment') else None
            qualifiers, kind = self.type_name()
            name = self.take().text
            if kind == 'sampler':
                self.samplers[name] = self.sampler()
            elif self.now.text == '(':
                self.function(start, role, kind, name)
            else:
                count = None
                if self.has('['):
                    count = int(self.take().text)
                    self.take(']')
                self.take('=')
                value = self.initializer()
                end = self.take(';')
                self.constants[name] = Node('constant', start, name=name, type=(kind, count), value=value, end=end)

    def sampler(self):
        self.take('(')
        settings, depth = [], 1
        while depth:
            text = self.take().text
            depth += (text == '(') - (text == ')')
            settings.append(text)
        self.take(';')
        return ''.join(settings[:-1])

    def struct(self, start):
        name = self.take().text
        self.structs[name] = fields = []
        self.take('{')
        while not self.has('}'):
            first = self.now
            _, kind = self.type_name()
            while True:
                field = self.take().text
                count = None
                if self.has('['):
                    count = int(self.take().text)
                    self.take(']')
                marks = self.attributes()
                fields.append(Node('field', first, name=field, type=kind, count=count, marks=marks))
                if not self.has(','):
                    break
            fields[-1].end = self.take(';')
        self.take(';')
        self.structs[name + '.token'] = start

    def function(self, start, role, result, name):
        self.take('(')
        arguments = []
        while not self.has(')'):
            qualifiers, kind = self.type_name()
            reference = self.take().text if self.now.text in '&*' else ''
            argument = self.take().text
            arguments.append(Node('argument', self.now, qualifiers=qualifiers, type=kind, reference=reference,
                                  name=argument, marks=self.attributes(),
                                  otherwise=self.expression() if self.has('=') else None))
            self.has(',')
        body = self.block()
        node = Node('function', start, role=role, result=result, name=name, arguments=arguments, body=body)
        if name in self.functions:
            raise SyntaxError(f'line {start.line}: two functions are called {name}')
        self.functions[name] = node

    # ---- statements
    def block(self):
        start = self.take('{')
        body = []
        while self.now.text != '}':
            body.append(self.statement())
        return Node('block', start, body=body, end=self.take('}'))

    def body(self):
        return self.block() if self.now.text == '{' else (
            lambda one: Node('block', one.token, body=[one], end=one.token))(self.statement())

    def statement(self):
        start = self.now
        text = start.text
        if text == '{':
            return self.block()
        if text == ';':
            self.take()
            return Node('block', start, body=[], end=start)
        if self.has('if'):
            self.take('(')
            test = self.expression()
            self.take(')')
            then = self.body()
            other = self.body() if self.has('else') else None
            return Node('if', start, test=test, then=then, other=other)
        if self.has('for'):
            self.take('(')
            first = self.simple()
            self.take(';')
            test = self.expression()
            self.take(';')
            step = self.expression()
            self.take(')')
            return Node('for', start, first=first, test=test, step=step, body=self.body())
        if self.has('while'):
            self.take('(')
            test = self.expression()
            self.take(')')
            return Node('while', start, test=test, body=self.body())
        if text in ('break', 'continue'):
            self.take()
            return Node(text, start, end=self.take(';'))
        if self.has('return'):
            value = None if self.now.text == ';' else self.initializer()
            return Node('return', start, value=value, end=self.take(';'))
        if text == 'constexpr' and self.peek() == 'sampler':
            self.take()
            self.take()
            name = self.take().text
            self.samplers[name] = self.sampler()
            return Node('block', start, body=[], end=start)
        if self.has('auto'):  # auto name = [&](arguments) { ... }: a small function inside of a function
            name = self.take().text
            for sign in ('=', '[', '&', ']', '('):
                self.take(sign)
            arguments = []
            while not self.has(')'):
                _, kind = self.type_name()
                arguments.append((kind, self.take().text))
                self.has(',')
            body = self.block()
            return Node('inner', start, name=name, arguments=arguments, body=body, end=self.take(';'))
        node = self.simple()
        node.end = self.take(';')
        return node

    def simple(self):
        start = self.now
        if start.text in QUALIFIERS or self.is_type(start.text) and self.peek() not in ('(', '.'):
            qualifiers, kind = self.type_name()
            reference = self.take().text if self.now.text in '&*' else ''
            names = []
            while True:
                name = self.take().text
                count = None
                if self.has('['):
                    count = int(self.take().text)
                    self.take(']')
                value = self.initializer() if self.has('=') else None
                names.append((name, count, value))
                if not self.has(','):
                    break
            return Node('declare', start, qualifiers=qualifiers, type=kind, reference=reference, names=names)
        return Node('do', start, value=self.expression())

    def initializer(self):
        if self.now.text != '{':
            return self.expression()
        start, parts = self.take(), []
        while not self.has('}'):
            parts.append(self.initializer())
            self.has(',')
        return Node('list', start, parts=parts)

    # ---- expressions
    def expression(self):
        left = self.choice()
        if self.now.text in ASSIGN:
            sign = self.take()
            return Node('assign', sign, sign=sign.text, left=left, right=self.expression())
        return left

    def choice(self):
        test = self.binary(0)
        if self.now.text == '?':
            token = self.take()
            yes = self.expression()
            self.take(':')
            return Node('choice', token, test=test, yes=yes, no=self.expression())
        return test

    def binary(self, level):
        if level == len(PRECEDENCE):
            return self.unary()
        left = self.binary(level + 1)
        while self.now.text in PRECEDENCE[level]:
            sign = self.take()
            left = Node('binary', sign, sign=sign.text, left=left, right=self.binary(level + 1))
        return left

    def unary(self):
        if self.now.text in ('-', '!', '~', '+', '&', '++', '--'):
            sign = self.take()
            return Node('unary', sign, sign=sign.text, value=self.unary())
        def first(what, token):  # *p and p-> mean p[0]
            return Node('index', token, value=what, index=Node('number', token, text='0'))

        if self.now.text == '*':
            star = self.take()
            return first(self.unary(), star)
        value = self.primary()
        while True:
            token = self.now
            if token.text == '->':
                value = first(value, token)
            if self.has('.') or self.has('->'):
                name = self.take().text
                if self.now.text == '(':
                    value = Node('method', token, value=value, name=name, arguments=self.arguments())
                else:
                    value = Node('member', token, value=value, name=name)
            elif self.has('['):
                value = Node('index', token, value=value, index=self.expression())
                self.take(']')
            elif token.text in ('++', '--'):
                self.take()
                value = Node('step', token, sign=token.text, value=value)
            else:
                return value

    def arguments(self):
        self.take('(')
        result = []
        while not self.has(')'):
            result.append(self.expression())
            self.has(',')
        return result

    def primary(self):
        token = self.take()
        if token.text == '(':
            value = self.expression()
            self.take(')')
            return Node('group', token, value=value)
        if token.kind == 'number':
            return Node('number', token, text=token.text)
        if token.text in ('true', 'false'):
            return Node('truth', token, text=token.text)
        if token.text == 'as_type':
            self.take('<')
            kind = self.take().text
            self.take('>')
            return Node('call', token, name='as_type', type=kind, arguments=self.arguments())
        if token.kind == 'name' and self.now.text == '(':
            return Node('call', token, name=token.text, arguments=self.arguments())
        if token.kind == 'name':
            return Node('name', token, name=token.text)
        raise SyntaxError(f'line {token.line}: did not expect {token.text!r}')


# ---------------------------------------------------------------- types
def plain(kind):
    """the type a value has once it is out of its buffer: packed_float3 -> float3, ushort -> uint"""
    if isinstance(kind, tuple):
        return kind
    kind = kind.replace('packed_', '')
    for small, big in (('half', 'float'), ('ushort', 'uint'), ('uchar', 'uint'), ('short', 'int'), ('char', 'int')):
        if kind.startswith(small):
            return big + kind[len(small):]
    return kind


def split(kind):
    """float3 -> ('float', 3); float -> ('float', 1); anything else -> (None, 0)"""
    found = re.match(r'^(float|int|uint|bool|whole|number)([234]?)$', kind) if isinstance(kind, str) else None
    return (found[1], int(found[2] or 1)) if found else (None, 0)


def joined(base, size):
    return base + (str(size) if size > 1 else '')


def wgsl(kind):
    if isinstance(kind, tuple):
        if kind[0] == 'array':
            return f'array<{wgsl(kind[1])}, {kind[2]}>'
        _, name, access = kind
        if access == 'write' or access == 'read_write':
            return f'texture_storage_{name[7:]}<rgba16float, {access}>'
        if name.startswith('depth'):
            return 'texture_depth_' + name[5:]
        return f'texture_{name[7:]}<f32>'
    base, size = split(kind)
    if size == 1:
        return SCALARS[base]
    if size:
        return f'vec{size}<bool>' if base == 'bool' else f'vec{size}{SUFFIX[base]}'
    if re.match(r'float\dx\d', kind):
        return f'mat{kind[5:]}f'
    return kind


LAYOUT = {'float': (4, 4), 'int': (4, 4), 'uint': (4, 4), 'half': (2, 2), 'short': (2, 2), 'ushort': (2, 2),
          'uchar': (1, 1), 'char': (1, 1), 'atomic_uint': (4, 4)}


def layout(kind, structs):
    """how many bytes a type takes in a Metal buffer, and on what multiple it starts"""
    if kind in structs:
        at = widest = 0
        for field in structs[kind]:
            size, step = layout(field.type, structs)
            at = (at + step - 1) // step * step + size * (field.count or 1)
            widest = max(widest, step)
        return (at + widest - 1) // widest * widest, widest
    if kind in LAYOUT:
        return LAYOUT[kind]
    if kind.startswith('packed_'):
        size, step = LAYOUT[kind[7:-1]]
        return size * int(kind[-1]), step
    if 'x' in kind:
        columns, rows = int(kind[5]), int(kind[7])
        return columns * (8 if rows == 2 else 16), 8 if rows == 2 else 16
    size, _ = LAYOUT[kind[:-1]]
    count = int(kind[-1])
    return size * (4 if count == 3 else count), size * (4 if count == 3 else count)


def is_simple(kind, structs):
    """can WGSL read this type from a buffer just as Metal lays it out?"""
    if kind in structs:
        return all(is_simple(f.type, structs) and split(f.type)[1] != 3 for f in structs[kind])
    return bool(re.match(r'^((float|int|uint)[24]?|float4x4|atomic_uint)$', kind))


# ---------------------------------------------------------------- from sentences to WGSL
SAME = set('abs floor ceil fract sqrt sin cos tan exp exp2 log log2 round trunc sign saturate normalize asin acos atan '
           'sinh cosh tanh length'.split())
JOINT = {'min': 'min', 'max': 'max', 'clamp': 'clamp', 'pow': 'pow', 'powr': 'pow', 'atan2': 'atan2', 'step': 'step',
         'smoothstep': 'smoothstep', 'fmod': '%'}
SWIZZLE = re.compile(r'^([xyzw]+|[rgba]+)$')


class Writer:
    """writes one entry with all it needs"""

    def __init__(self, parsed, entry):
        self.p, self.entry = parsed, parsed.functions[entry]
        self.stage = self.entry.role
        self.done, self.output, self.used = set(), {}, {}
        self.names, self.pre, self.counter = [], [[]], 0
        self.bindings, self.ending = [], ''

    def fail(self, node, why):
        raise TypeError(f'{self.entry.name}, line {node.token.line}: {why}')

    # ---- names
    @staticmethod
    def safe(name):
        return name + '_' if name.rstrip('_') in RESERVED else name

    def find(self, name):
        for scope in reversed(self.names):
            if name in scope:
                return scope[name]
        return None

    # ---- conversions
    def convert(self, code, kind, want, node=None):
        """the code for a value of type `kind` where a `want` is needed"""
        want = plain(want)
        if kind == want or want is None:
            return code
        base, size = split(kind)
        base2, size2 = split(want)
        if not size or not size2:
            if node:
                self.fail(node, f'cannot make {want} from {kind}')
            return code
        if base == 'whole':  # a number without a point in the source: it fits everywhere
            code = {'float': code + '.0', 'uint': code + 'u', 'int': code}.get(base2, code)
            if base2 == 'bool':
                code = 'true' if code != '0' else 'false'
            return code if size2 == 1 else f'{wgsl(want)}({code})'
        if base == 'number':
            if base2 != 'float':
                code = f'{SCALARS[base2]}({code})'
            return code if size2 == 1 else f'{wgsl(want)}({code})'
        if size == size2:
            return f'{wgsl(want)}({code})'
        if size == 1:
            return f'{wgsl(want)}({code if base == base2 else SCALARS[base2] + "(" + code + ")"})'
        self.fail(node, f'cannot make {want} from {kind}') if node else None
        return code

    @staticmethod
    def common(kinds):
        """the type that several values meet in"""
        order = ['bool', 'whole', 'int', 'uint', 'number', 'float']
        parts = [split(k) for k in kinds]
        base = max((b for b, _ in parts), key=order.index)
        if base == 'number' and any(b in ('int', 'uint') for b, _ in parts):
            base = 'float'
        size = max(s for _, s in parts)
        if size > 1:
            base = {'whole': 'int', 'number': 'float'}.get(base, base)
        return joined(base, size)

    def test(self, node):
        """a condition"""
        code, kind = self.value(node)
        if kind == 'bool':
            return code
        base, _ = split(kind)
        code = f'({code})' if ' ' in code else code
        return f'({code} != {"0.0" if base == "float" else "0u" if base == "uint" else "0"})'

    # ---- expressions: each returns (code, type)
    def value(self, node):
        return getattr(self, 'value_' + node.kind)(node)

    def value_group(self, node):
        code, kind = self.value(node.value)
        return (code if re.match(r'^[\w.]+$', code) else f'({code})'), kind

    def value_truth(self, node):
        return node.text, 'bool'

    def value_number(self, node):
        text = node.text
        if text[:2].lower() == '0x':
            return (text.rstrip('uU') + 'u', 'uint') if text[-1] in 'uU' else (text, 'whole')
        if text[-1] in 'uU':
            return text[:-1] + 'u', 'uint'
        text = text.rstrip('fFhH')
        if re.match(r'^\d+$', text):
            return text, 'whole' if node.text == text else 'number'
        mantissa, _, power = text.lower().partition('e')
        mantissa = ('0' if mantissa[0] == '.' else '') + mantissa + ('0' if mantissa[-1] == '.' else '')
        return mantissa + ('e' + power if power else ''), 'number'

    def value_name(self, node):
        found = self.find(node.name)
        if found is None:
            if node.name in self.p.constants:
                self.need_constant(node.name)
                kind, count = self.p.constants[node.name].type
                return self.safe(node.name), ('array', kind, count) if count else kind
            self.fail(node, f'unknown name {node.name}')
        code, kind, how = found
        if how == 'alias':
            return self.value(code)
        if how == 'pointer':
            return f'(*{code})', kind
        return code, kind

    def value_member(self, node):
        if node.value.kind == 'name':
            found = self.find(node.value.name)
            if found and found[2] == 'bundle':  # a struct of textures: its parts are separate names
                return found[0][node.name]
        code, kind = self.value(node.value)
        if kind in self.p.structs:
            for field in self.p.structs[kind]:
                if field.name == node.name:
                    inner = plain(field.type)
                    return f'{code}.{self.safe(node.name)}', ('array', inner, field.count) if field.count else inner
            self.fail(node, f'{kind} has no {node.name}')
        base, size = split(kind)
        if size and SWIZZLE.match(node.name):
            if base in ('whole', 'number'):
                self.fail(node, 'a part of a plain number')
            if size == 1:
                return f'{wgsl(joined(base, len(node.name)))}({code})', joined(base, len(node.name))
            return f'{code}.{node.name}', joined(base, len(node.name))
        self.fail(node, f'{kind} has no {node.name}')

    def index_code(self, node):
        code, kind = self.value(node)
        if split(kind)[0] not in ('int', 'uint', 'whole'):
            self.fail(node, 'an index has to be a whole number')
        return code

    def raw_place(self, node):
        """for buf[i] where buf holds packed data: the code of that place"""
        if node.kind == 'name':
            found = self.find(node.name)
            if found and found[2] == 'alias':
                return self.raw_place(found[0])
        if node.kind == 'index' and node.value.kind == 'name':
            found = self.find(node.value.name)
            if found and found[2] in ('raw', 'raw pointer'):
                name = f'(*{found[0]})' if found[2] == 'raw pointer' else found[0]
                return f'{name}[{self.index_code(node.index)}]', found[1]
        return None

    def value_index(self, node):
        raw = self.raw_place(node)
        if raw:
            code, kind = raw
            self.need_loader(kind)
            return f'load_{kind}({code})', plain(kind)
        code, kind = self.value(node.value)
        index = self.index_code(node.index)
        if isinstance(kind, tuple) and kind[0] in ('array', 'buffer'):
            return f'{code}[{index}]', plain(kind[1])
        if isinstance(kind, str) and re.match(r'float\dx\d', kind):
            return f'{code}[{index}]', joined('float', int(kind[7]))
        base, size = split(kind)
        if size > 1:
            return f'{code}[{index}]', base
        self.fail(node, f'cannot look into {kind}')

    def value_unary(self, node):
        if node.sign in ('++', '--'):
            self.fail(node, 'step inside of an expression')
        if node.sign == '!':
            return f'!({self.test(node.value)})', 'bool'
        code, kind = self.value(node.value)
        if node.sign == '+':
            return code, kind
        if node.value.kind in ('binary', 'choice'):
            code = f'({code})'
        if node.sign == '-' and code.startswith('-'):
            code = f'({code})'
        return node.sign + code, kind

    def value_binary(self, node):
        sign = node.sign
        if sign in ('&&', '||'):
            sides = []
            for side in (node.left, node.right):
                code = self.test(side)
                mixed = side.kind == 'binary' and side.sign in ('&&', '||') and side.sign != sign
                sides.append(f'({code})' if mixed else code)
            return f'{sides[0]} {sign} {sides[1]}', 'bool'
        (left, a), (right, b) = self.value(node.left), self.value(node.right)
        left, right = self.wrapped(node.left, left, sign, False), self.wrapped(node.right, right, sign, True)
        if isinstance(a, str) and isinstance(b, str) and ('x' in a or 'x' in b) and 'float' in a + b:
            return self.matrix(node, sign, left, a, right, b)
        if not split(a)[1] or not split(b)[1]:
            self.fail(node, f'{a} {sign} {b}')
        if sign in ('<<', '>>'):
            size = split(a)[1]
            return f'{left} {sign} {self.convert(right, b, joined("uint", size))}', a
        meet = self.common([a, b])
        base, size = split(meet)
        if sign in ('<', '>', '<=', '>=', '==', '!=', '&', '|', '^'):
            left, right = self.convert(left, a, meet), self.convert(right, b, meet)
            compares = sign not in ('&', '|', '^')
            return f'{left} {sign} {right}', joined('bool', size) if compares else meet
        if base == 'bool':
            meet = joined('float', size)
            base = 'float'
        # a single number next to a vector is fine as it is, but both must be of the same kind
        left = self.convert(left, a, joined(base, split(a)[1]))
        right = self.convert(right, b, joined(base, split(b)[1]))
        return f'{left} {sign} {right}', meet

    LEVEL = {sign: level for level, signs in enumerate(PRECEDENCE) for sign in signs}

    def wrapped(self, node, code, sign, is_right):
        """puts brackets where WGSL wants them (it is stricter than Metal about shifts and bit operations)"""
        if node.kind == 'choice':
            return code
        if node.kind != 'binary':
            return code
        inner, outer = self.LEVEL[node.sign], self.LEVEL[sign]
        picky = ('<<', '>>', '&', '|', '^', '<', '>', '<=', '>=', '==', '!=')
        if inner < outer or (is_right and inner == outer) or (sign in picky or node.sign in picky) and node.sign != sign:
            return f'({code})'
        return code

    def matrix(self, node, sign, left, a, right, b):
        if 'x' in a and 'x' in b:
            return f'{left} {sign} {right}', a
        if 'x' in a:
            base, size = split(b)
            if size == 1:
                return f'{left} * {self.convert(right, b, "float")}', a
            return f'{left} * {right}', joined('float', int(a[7]))
        base, size = split(a)
        if size == 1:
            return f'{self.convert(left, a, "float")} * {right}', b
        return f'{left} * {right}', joined('float', int(b[5]))

    def is_heavy(self, node):
        """does it call one of our functions or read a picture?"""
        if node.kind in ('call', 'method') and (
                node.kind == 'method' or node.name in self.p.functions or self.find(node.name)):
            return True
        for part in ('value', 'left', 'right', 'test', 'yes', 'no', 'index'):
            child = getattr(node, part, None)
            if isinstance(child, Node) and self.is_heavy(child):
                return True
        return any(self.is_heavy(a) for a in getattr(node, 'arguments', []) + getattr(node, 'parts', []))

    def value_choice(self, node):
        test = self.test(node.test)
        if not (self.is_heavy(node.yes) or self.is_heavy(node.no) or self.raw_place(node.yes)):
            (yes, a), (no, b) = self.value(node.yes), self.value(node.no)
            kind = a if a == b else self.common([a, b])
            kind = {'whole': 'int', 'number': 'float'}.get(kind, kind)
            return f'select({self.convert(no, b, kind)}, {self.convert(yes, a, kind)}, {test})', kind
        self.pre.append([])
        yes, a = self.value(node.yes)
        before_yes = self.pre.pop()
        self.pre.append([])
        no, b = self.value(node.no)
        before_no = self.pre.pop()
        kind = a if a == b else self.common([a, b])
        kind = {'whole': 'int', 'number': 'float'}.get(kind, kind)
        self.counter += 1
        name = f'chosen{self.counter}'
        lines = [f'var {name}: {wgsl(kind)};', f'if ({test}) {{']
        lines += ['  ' + line for line in before_yes + [f'{name} = {self.convert(yes, a, kind)};']]
        lines += ['} else {']
        lines += ['  ' + line for line in before_no + [f'{name} = {self.convert(no, b, kind)};']] + ['}']
        self.pre[-1].extend(lines)
        return name, kind

    def value_list(self, node, want=None):
        if want is None:
            self.fail(node, 'a list without a type')
        if isinstance(want, tuple) and want[0] == 'array':
            parts = []
            for part in node.parts:
                code, kind = self.value(part)
                parts.append(self.convert(code, kind, want[1], part))
            return f'{wgsl(("array", plain(want[1]), want[2]))}({", ".join(parts)})', want
        parts = []
        self.need_struct(want)
        for field, part in zip(self.p.structs[want], node.parts):
            code, kind = self.value(part)
            parts.append(self.convert(code, kind, field.type, part))
        for field in self.p.structs[want][len(node.parts):]:
            parts.append(f'{wgsl(plain(field.type))}()')
        return f'{want}({", ".join(parts)})', want

    # ---- calls
    def value_call(self, node):
        name = node.name
        if name in self.p.functions:
            return self.our_function(node)
        inner = self.find(name)
        if inner:
            return self.inner_function(inner[0], node)
        if BASIC.match(name) and name != 'void':
            return self.constructor(node)
        if name == 'as_type':
            code, kind = self.value(node.arguments[0])
            return f'bitcast<{wgsl(node.type)}>({code})', node.type
        if name.startswith('atomic_'):
            place = node.arguments[0].value
            code, _ = self.value(place)
            if name == 'atomic_load_explicit':
                return f'atomicLoad(&{code})', 'uint'
            amount, kind = self.value(node.arguments[1])
            does = {'atomic_store_explicit': 'atomicStore', 'atomic_fetch_add_explicit': 'atomicAdd'}[name]
            return f'{does}(&{code}, {self.convert(amount, kind, "uint")})', 'uint'
        given = [self.value(a) for a in node.arguments]
        if name in SAME:
            code, kind = given[0]
            base, size = split(kind)
            if base in ('whole', 'number') or base in ('int', 'uint') and name not in ('abs', 'sign'):
                code, kind = self.convert(code, kind, joined('float', size)), joined('float', size)
            return f'{name}({code})', 'float' if name == 'length' else kind
        if name in ('dfdx', 'dfdy', 'fwidth'):
            return f'{ {"dfdx": "dpdx", "dfdy": "dpdy"}.get(name, name) }({given[0][0]})'.replace(' ', ''), given[0][1]
        if name == 'rsqrt':
            return f'inverseSqrt({given[0][0]})', given[0][1]
        if name in JOINT:
            kind = self.common([k for _, k in given])
            if name not in ('min', 'max', 'clamp'):
                kind = joined('float', split(kind)[1])
            kind = {'whole': 'int', 'number': 'float'}.get(kind, kind)
            codes = [self.convert(c, k, kind) for c, k in given]
            if name == 'fmod':
                return f'(({codes[0]}) % ({codes[1]}))', kind
            return f'{JOINT[name]}({", ".join(codes)})', kind
        if name == 'mix':
            kind = joined('float', max(split(k)[1] for _, k in given))
            codes = [self.convert(c, k, kind) for c, k in given[:2]]
            code, amount = given[2]
            codes.append(self.convert(code, amount, joined('float', split(amount)[1])))
            return f'mix({", ".join(codes)})', kind
        if name == 'select':
            size = split(given[2][1])[1]
            kind = self.common([given[0][1], given[1][1]])
            kind = joined({'whole': 'int', 'number': 'float'}.get(split(kind)[0], split(kind)[0]),
                          max(size, split(kind)[1]))
            codes = [self.convert(c, k, kind) for c, k in given[:2]]
            return f'select({codes[0]}, {codes[1]}, {given[2][0]})', kind
        if name in ('dot', 'distance'):
            return f'{name}({given[0][0]}, {given[1][0]})', 'float'
        if name in ('cross', 'reflect'):
            return f'{name}({given[0][0]}, {given[1][0]})', given[0][1]
        if name in ('any', 'all'):
            return f'{name}({given[0][0]})', 'bool'
        if name == 'transpose':
            return f'transpose({given[0][0]})', given[0][1]
        self.fail(node, f'unknown function {name}')

    def inner_function(self, inner, node):
        """WGSL has no functions inside of functions: their lines are written out at every call"""
        self.counter += 1
        saved, self.ending = self.ending, f'_{self.counter}'
        scope = {}
        for (kind, name), given in zip(inner.arguments, node.arguments):
            code, sort = self.value(given)
            self.pre[-1].append(f'let {name}{self.ending}: {wgsl(kind)} = {self.convert(code, sort, kind)};')
            scope[name] = (name + self.ending, kind, 'value')
        self.names.append(scope)
        result = '', 'void'
        for part in inner.body.body:
            if part.kind == 'return':
                result = self.value(part.value)
            else:
                self.pre.append([])
                lines = self.statement(part)
                self.pre.pop()
                self.pre[-1].extend(lines)
        self.names.pop()
        self.ending = saved
        return (f'({result[0]})' if result[0] else ''), result[1]

    def constructor(self, node):
        want = plain(node.name)
        given = [self.value(a) for a in node.arguments]
        if 'x' in want:
            columns, rows = int(want[5]), int(want[7])
            if len(given) == 1:
                return f'mat{columns}x{rows}f({given[0][0]})', want
            each = joined('float', rows) if len(given) == columns else 'float'
            return f'{wgsl(want)}({", ".join(self.convert(c, k, each) for c, k in given)})', want
        base, size = split(want)
        if len(given) == 1:
            code, kind = given[0]
            if isinstance(kind, tuple) and kind[0] == 'array':
                return f'{wgsl(want)}({", ".join(f"{code}[{i}]" for i in range(size))})', want
            if kind == want:
                return code, want
            return self.convert(code, kind, want, node), want
        codes = [self.convert(c, k, joined(base, split(k)[1])) for c, k in given]
        return f'{wgsl(want)}({", ".join(codes)})', want

    def our_function(self, node):
        function = self.p.functions[node.name]
        for given, argument in zip(node.arguments, function.arguments):
            if argument.reference == '*' and given.kind == 'member':  # a list inside of a struct is handed over whole
                argument.type, argument.reference = self.value(given)[1], ''
        self.need_function(node.name)
        codes = []
        left_out = [a.otherwise for a in function.arguments[len(node.arguments):]]
        for given, argument in zip(node.arguments + left_out, function.arguments):
            how = self.passing(argument)
            if how == 'global':
                continue
            if how == 'bundle':
                bundle = self.find(given.name)[0]
                codes += [bundle[f.name][0] for f in self.p.structs[argument.type]]
            elif how == 'pointer':
                code, kind = self.value(given)
                if kind != plain(argument.type):
                    self.fail(given, f'needs a {argument.type}')
                codes.append(code[2:-1] if code.startswith('(*') and code.endswith(')') and '.' not in code else f'&{code}')
            elif how == 'buffer':
                code, _, kind = self.find(given.name)
                codes.append(code if 'pointer' in kind else f'&{code}')
            else:
                code, kind = self.value(given)
                codes.append(code if kind == plain(argument.type) else self.convert(code, kind, argument.type, given))
        return f'{self.safe(node.name)}({", ".join(codes)})', plain(function.result)

    def passing(self, argument):
        """how an argument of one of our functions is handed over"""
        if argument.type == 'Frame':
            return 'global'
        if isinstance(argument.type, tuple):  # a texture, or a list
            return 'value'
        fields = self.p.structs.get(argument.type, [])
        if fields and isinstance(fields[0].type, tuple):
            return 'bundle'
        if argument.reference == '*':
            return 'buffer'
        if argument.reference == '&' and 'thread' in argument.qualifiers and 'const' not in argument.qualifiers:
            return 'pointer'
        return 'value'

    def value_method(self, node):
        code, kind = self.value(node.value)
        if not (isinstance(kind, tuple) and kind[0] == 'texture'):
            self.fail(node, f'{kind} has no function {node.name}')
        _, name, access = kind
        is_depth = name.startswith('depth')
        result = 'float' if is_depth else 'float4'
        flat = '3d' if '3d' in name else '2d'
        is_array = name.endswith('array')
        if node.name in ('get_width', 'get_height'):
            return f'textureDimensions({code}).{"x" if node.name == "get_width" else "y"}', 'uint'
        given = node.arguments
        if node.name == 'read':
            at, _ = self.value(given[0])
            if access == 'read_write':
                return f'textureLoad({code}, {at})', result
            layer = f', {self.value(given[1])[0]}' if is_array else ''
            level = given[2 if is_array else 1:]
            return f'textureLoad({code}, {at}{layer}, {self.value(level[0])[0] if level else "0"})', result
        if node.name == 'write':
            what, sort = self.value(given[0])
            at, _ = self.value(given[1])
            return f'textureStore({code}, {at}, {self.convert(what, sort, "float4")})', 'void'
        sampler = given[0].name
        self.used[sampler] = self.p.samplers[sampler]
        place, sort = self.value(given[1])
        place = self.convert(place, sort, 'float' + flat[0])
        rest, layer = list(given[2:]), ''
        if is_array:
            code_, sort = self.value(rest.pop(0))
            layer = ', ' + self.convert(code_, sort, 'int' if sort != 'uint' else 'uint')
        if node.name == 'sample_compare':
            against, sort = self.value(rest.pop(0))
            return f'textureSampleCompareLevel({code}, {sampler}, {place}{layer}, {against})', 'float'
        if node.name != 'sample':
            self.fail(node, f'unknown texture function {node.name}')
        how = rest.pop(0) if rest else None
        if how is None:
            has_copies = 'mip_filter' in self.p.samplers[sampler]
            if self.stage == 'fragment' and has_copies:
                return f'textureSample({code}, {sampler}, {place}{layer})', result
            return f'textureSampleLevel({code}, {sampler}, {place}{layer}, {"0" if is_depth else "0.0"})', result
        given = [self.value(a) for a in how.arguments]
        if how.name == 'gradient2d':
            return f'textureSampleGrad({code}, {sampler}, {place}{layer}, {given[0][0]}, {given[1][0]})', result
        amount = self.convert(*given[0], 'int' if is_depth else 'float')
        if how.name == 'bias' and self.stage == 'fragment':
            return f'textureSampleBias({code}, {sampler}, {place}{layer}, {amount})', result
        return f'textureSampleLevel({code}, {sampler}, {place}{layer}, {amount})', result

    # ---- things that change something
    def place(self, node):
        """the left side of an assignment -> (code, type)"""
        return self.value(node)

    def assign(self, node):
        left, sign = node.left, node.sign
        raw = self.raw_place(left)
        if raw:
            code, kind = raw
            value, sort = self.value(node.right)
            self.need_loader(kind)
            return [f'{code} = store_{kind}({self.convert(value, sort, kind)});']
        if left.kind == 'member':  # a.xy = ... has to be put together again
            inner = self.raw_place(left.value)
            if inner:
                return self.assign_packed(node, left.name, *inner)
            _, whole = self.value(left.value) if left.value.kind != 'name' or not (
                self.find(left.value.name) or ['', '', ''])[2] == 'bundle' else (None, None)
            base, size = split(whole)
            if size and len(left.name) > 1:
                outer, _ = self.value(left.value)
                letters = 'xyzw' if left.name[0] in 'xyzw' else 'rgba'
                value, sort = self.value(node.right)
                part = joined(base, len(left.name))
                self.counter += 1
                name = f'part{self.counter}'
                if sign == '=':
                    value = self.convert(value, sort, part)
                else:
                    value = f'{outer}.{left.name} {sign[:-1]} ({self.convert(value, sort, joined(base, split(sort)[1]))})'
                lines = [f'let {name} = {value};']
                order = [f'{name}.{"xyzw"[left.name.index(c)]}' if c in left.name else f'{outer}.{c}'
                         for c in letters[:size]]
                return lines + [f'{outer} = {wgsl(whole)}({", ".join(order)});']
        code, kind = self.place(left)
        if node.right.kind == 'list':
            value, sort = self.value_list(node.right, kind)
        else:
            value, sort = self.value(node.right)
        if sign == '=':
            return [f'{code} = {self.convert(value, sort, kind, node)};']
        if sign in ('<<=', '>>='):
            return [f'{code} {sign} {self.convert(value, sort, "uint")};']
        if 'x' in kind or sort in ('float3x3', 'float4x4'):
            return [f'{code} = {code} {sign[:-1]} {value};']
        base, size = split(kind)
        if split(sort)[0] == 'float' and base in ('int', 'uint'):
            return [f'{code} = {wgsl(kind)}({wgsl(joined("float", size))}({code}) {sign[:-1]} {value});']
        if sign in ('&=', '|=', '^='):
            return [f'{code} {sign} {self.convert(value, sort, kind)};']
        return [f'{code} {sign} {self.convert(value, sort, joined(base, split(sort)[1]))};']

    def assign_packed(self, node, name, place, kind):
        """buffer[i].name = value, where the buffer holds packed structs: goes straight into its 32 bit words"""
        at = 0
        for field in self.p.structs[kind]:
            size, step = layout(field.type, self.p.structs)
            at = (at + step - 1) // step * step
            if field.name == name:
                break
            at += size * (field.count or 1)
        base, many = split(plain(field.type))
        if node.sign != '=' or field.count or size != 4 * many:
            self.fail(node, 'cannot change this part of a packed struct')
        value, sort = self.value(node.right)
        self.counter += 1
        part = f'part{self.counter}'
        lines = [f'let {part} = {self.convert(value, sort, plain(field.type))};']
        for i in range(many):
            one = part + ('.' + 'xyzw'[i] if many > 1 else '')
            lines.append(f'{place}[{at // 4 + i}] = {one if base == "uint" else f"bitcast<u32>({one})"};')
        return lines

    def changed(self, function):
        """all names that a function changes"""
        found = set()

        def root(node):
            while node.kind in ('member', 'index', 'group'):
                node = node.value
            if node.kind == 'name':
                found.add(node.name)

        def walk(node):
            if isinstance(node, (list, tuple)):
                for part in node:
                    walk(part)
            if not isinstance(node, Node):
                return
            if node.kind == 'assign':
                root(node.left)
            elif node.kind == 'step' or node.kind == 'unary' and node.sign in ('++', '--'):
                root(node.value)
            elif node.kind == 'call' and node.name in self.p.functions:
                for given, argument in zip(node.arguments, self.p.functions[node.name].arguments):
                    if self.passing(argument) == 'pointer':
                        root(given)
            for part in vars(node).values():
                if part is not node.token:
                    walk(part)
        walk(function.body)
        return found

    # ---- statements
    def flush(self, lines):
        before, self.pre[-1] = self.pre[-1], []
        return before + lines

    def statement(self, node):
        lines = [c for c in node.token.before]
        made = getattr(self, 'write_' + node.kind)(node)
        end = getattr(node, 'end', None)
        if end is not None and end.after and made and node.kind != 'block':
            made[-1] += ' ' + end.after
        return lines + made

    def write_block(self, node, scope=None):
        if not node.body:
            return []
        self.names.append(scope if scope is not None else {})
        lines = []
        for part in node.body:
            lines += self.statement(part)
        self.names.pop()
        return ['{'] + ['  ' + line for line in lines] + ['}']

    def braces(self, node):
        lines = self.write_block(node) or ['{', '}']
        return lines

    def write_do(self, node):
        value = node.value
        if value.kind == 'assign' and value.right.kind == 'assign':  # a = b = c
            again = Node('assign', value.token, sign=value.sign, left=value.left, right=value.right.left)
            return self.write_do(Node('do', node.token, value=value.right)) + self.flush(self.assign(again))
        if value.kind == 'assign':
            return self.flush(self.assign(value))
        if value.kind in ('step', 'unary') and value.sign in ('++', '--'):
            code, kind = self.value(value.value)
            return self.flush([f'{code} {value.sign[0]}= 1.0;' if kind == 'float' else f'{code}{value.sign};'])
        if value.kind == 'call' and value.name == 'discard_fragment':
            return ['discard;']
        code, kind = self.value(value)
        if value.kind == 'call' and value.name in self.p.functions and kind != 'void':
            code = f'_ = {code}'
        elif value.kind == 'call' and value.name == 'atomic_fetch_add_explicit':
            code = f'_ = {code}'
        return self.flush([code + ';'] if code else [])

    def write_inner(self, node):
        self.names[-1][node.name] = (node, None, 'inner')
        return []

    def write_declare(self, node):
        lines = []
        for name, count, value in node.names:
            kind = plain(node.type)
            code = self.safe(name) + self.ending
            if kind in self.p.structs:
                self.need_struct(kind)
                if isinstance(self.p.structs[kind][0].type, tuple):
                    parts = {f.name: self.value(p) for f, p in zip(self.p.structs[kind], value.parts)}
                    self.names[-1][name] = (parts, kind, 'bundle')
                    continue
            if node.reference == '&' and 'const' not in node.qualifiers and 'constant' not in node.qualifiers:
                self.names[-1][name] = (value, kind, 'alias')  # another name for a place in a buffer
                continue
            if count:
                kind = ('array', kind, count)
            if value is None:
                lines += self.flush([f'var {code}: {wgsl(kind)};'])
            else:
                if value.kind == 'list':
                    text, sort = self.value_list(value, kind)
                else:
                    text, sort = self.value(value)
                    text = self.convert(text, sort, kind, value) if sort != kind else text
                word = 'var' if name in self.now_changed else 'let'
                note = '' if re.match(r'^(vec|mat|f32|u32|i32|array)', text) else f': {wgsl(kind)}'
                lines += self.flush([f'{word} {code}{note} = {text};'])
            self.names[-1][name] = (code, kind, 'value')
        return lines

    def write_if(self, node):
        lines = self.flush([f'if ({self.test(node.test)}) {{'])
        lines += self.braces(node.then)[1:-1]
        other = node.other
        if other is None:
            return lines + ['}']
        inside = self.braces(other)[1:-1]
        return lines + ['} else {'] + inside + ['}']

    def write_for(self, node):
        self.names.append({})
        first = self.write_declare(node.first) if node.first.kind == 'declare' else self.write_do(node.first)
        if len(first) != 1:
            self.fail(node, 'a loop that starts with more than one thing')
        test = self.test(node.test)
        step = self.write_do(Node('do', node.token, value=node.step))
        if self.pre[-1] or len(step) != 1:
            self.fail(node, 'a loop condition that needs a line of its own')
        lines = [f'for ({first[0]} {test}; {step[0].rstrip(";")}) {{'] + self.braces(node.body)[1:-1] + ['}']
        self.names.pop()
        return lines

    def write_while(self, node):
        test = self.test(node.test)
        if self.pre[-1]:
            self.fail(node, 'a loop condition that needs a line of its own')
        return [f'while ({test}) {{'] + self.braces(node.body)[1:-1] + ['}']

    def write_break(self, node):
        return ['break;']

    def write_continue(self, node):
        return ['continue;']

    def write_return(self, node):
        if node.value is None:
            return ['return;']
        want = plain(self.now_result)
        if node.value.kind == 'list':
            code, kind = self.value_list(node.value, want)
        else:
            code, kind = self.value(node.value)
        return self.flush([f'return {self.convert(code, kind, want, node) if kind != want else code};'])

    # ---- what goes round the functions
    def need_constant(self, name):
        if name in self.done:
            return
        self.done.add(name)
        node = self.p.constants[name]
        kind, count = node.type
        if count:
            code, _ = self.value_list(node.value, ('array', kind, count))
            kind = ('array', kind, count)
        else:
            code, sort = self.value(node.value)
            code = self.convert(code, sort, kind)
        self.output.setdefault('constants', []).append(f'const {self.safe(name)}: {wgsl(kind)} = {code};')

    def need_struct(self, name):
        if name in self.done or name not in self.p.structs:
            return
        self.done.add(name)
        fields = self.p.structs[name]
        if isinstance(fields[0].type, tuple):
            return
        lines, location = [f'struct {name} {{'], 0
        is_stage = any(f.marks for f in fields)
        for field in fields:
            kind = plain(field.type)
            self.need_struct(kind)
            mark = ''
            if 'position' in field.marks:
                mark = '@builtin(position) ' + ('@invariant ' if 'invariant' in field.marks else '')
            elif 'color' in field.marks:
                mark = f'@location({field.marks["color"]}) '
            elif is_stage:
                mark = f'@location({location}) '
                location += 1
                if 'flat' in field.marks:
                    mark += '@interpolate(flat) '
            sort = ('array', kind, field.count) if field.count else kind
            lines.append(f'  {mark}{self.safe(field.name)}: {wgsl(sort)},')
        self.output.setdefault('structs', []).append('\n'.join(lines + ['}']))

    def need_loader(self, kind):
        """functions that turn the 32 bit words of a buffer into a struct and back"""
        if 'load ' + kind in self.done:
            return
        self.done.add('load ' + kind)
        size, _ = layout(kind, self.p.structs)
        count = size // 4
        words_ = [None] * count
        fields = self.p.structs.get(kind) or [Node('field', None, name='', type=kind, count=None)]
        parts, at = [], 0

        def number(sort, at):
            """one number at a byte -> the code that reads it; notes how to write it"""
            word, shift = at // 4, at % 4 * 8
            if sort in ('float', 'int', 'uint'):
                return f'bitcast<{SCALARS[sort]}>(w[{word}])' if sort != 'uint' else f'w[{word}]'
            if sort == 'half':
                return f'unpack2x16float(w[{word}]).{"xy"[shift // 16]}'
            wide = 16 if 'short' in sort else 8
            code = f'extractBits(w[{word}], {shift}u, {wide}u)'
            return code if sort[0] == 'u' else f'extractBits(bitcast<i32>(w[{word}]), {shift}u, {wide}u)'

        def keep(sort, at, code):
            word, shift = at // 4, at % 4 * 8
            if sort in ('float', 'int'):
                words_[word] = f'bitcast<u32>({code})'
            elif sort == 'uint':
                words_[word] = code
            elif sort == 'half':
                piece = f'(pack2x16float(vec2f({code}, 0.0)) << {shift}u)'
                words_[word] = f'{words_[word]} | {piece}' if words_[word] else piece
            else:
                wide = 16 if 'short' in sort else 8
                piece = f'((bitcast<u32>({code}) & {2 ** wide - 1}u) << {shift}u)'
                words_[word] = f'{words_[word]} | {piece}' if words_[word] else piece

        for field in fields:
            single = field.type.replace('packed_', '')
            sort, many = (single, 1) if single in LAYOUT else (single[:-1], int(single[-1]))
            bytes_, step = layout(field.type, self.p.structs)
            at = (at + step - 1) // step * step
            each = []
            for i in range(field.count or 1):
                codes = [number(sort, at + n * LAYOUT[sort][0]) for n in range(many)]
                target = f'v.{self.safe(field.name)}' if field.name else 'v'
                target += f'[{i}]' if field.count else ''
                for n in range(many):
                    keep(sort, at + n * LAYOUT[sort][0], target + ('.' + 'xyzw'[n] if many > 1 else ''))
                each.append(f'{wgsl(plain(single))}({", ".join(codes)})' if many > 1 else codes[0])
                at += bytes_
            parts.append(f'array<{wgsl(plain(single))}, {field.count}>({", ".join(each)})' if field.count else each[0])
        result = wgsl(plain(kind))
        self.need_struct(kind)
        body = f'{result}({", ".join(parts)})' if kind in self.p.structs else parts[0]
        stored = ', '.join(w or '0u' for w in words_)
        lines = [f'fn load_{kind}(w: array<u32, {count}>) -> {result} {{', f'  return {body};', '}']
        lines += [f'fn store_{kind}(v: {result}) -> array<u32, {count}> {{', f'  return array<u32, {count}>({stored});', '}']
        self.output.setdefault('loaders', []).append('\n'.join(lines))

    def need_function(self, name):
        if name in self.done:
            return
        self.done.add(name)
        function = self.p.functions[name]
        saved = self.names, self.pre, getattr(self, 'now_changed', None), getattr(self, 'now_result', None)
        scope, codes, copies = {}, [], []
        self.now_changed, self.now_result = self.changed(function), function.result
        for argument in function.arguments:
            code, kind, how = self.safe(argument.name), plain(argument.type), self.passing(argument)
            if how == 'global':
                scope[argument.name] = ('frame', 'Frame', 'value')
                self.need_struct('Frame')
            elif how == 'bundle':
                parts = {}
                for field in self.p.structs[kind]:
                    codes.append(f'{code}_{field.name}: {wgsl(field.type)}')
                    parts[field.name] = (f'{code}_{field.name}', field.type)
                scope[argument.name] = (parts, kind, 'bundle')
            elif how == 'pointer':
                self.need_struct(kind)
                codes.append(f'{code}: ptr<function, {wgsl(kind)}>')
                scope[argument.name] = (code, kind, 'pointer')
            elif how == 'buffer':
                access = 'read' if 'const' in argument.qualifiers or 'constant' in argument.qualifiers else 'read_write'
                simple = is_simple(argument.type, self.p.structs)
                self.need_struct(kind)
                inner = wgsl(kind) if simple else f'array<u32, {layout(argument.type, self.p.structs)[0] // 4}>'
                codes.append(f'{code}: ptr<storage, array<{inner}>, {access}>')
                scope[argument.name] = (code, ('buffer', kind), 'pointer') if simple else (code, argument.type, 'raw pointer')
            else:
                self.need_struct(kind)
                if argument.name in self.now_changed:
                    codes.append(f'{code}0: {wgsl(kind)}')
                    copies.append(f'  var {code} = {code}0;')
                else:
                    codes.append(f'{code}: {wgsl(kind)}')
                scope[argument.name] = (code, kind, 'value')
        self.names, self.pre = [scope], [[]]
        body = self.braces(function.body)
        result = '' if function.result == 'void' else f' -> {wgsl(plain(function.result))}'
        self.need_struct(plain(function.result))
        lines = function.token.before + [f'fn {self.safe(name)}({", ".join(codes)}){result} {{'] + copies + body[1:]
        self.names, self.pre, self.now_changed, self.now_result = saved
        self.output.setdefault('functions', []).append('\n'.join(lines))

    # ---- the entry itself
    def write(self):
        entry = self.entry
        self.now_changed, self.now_result = self.changed(entry), entry.result
        scope, codes, first = {}, [], []
        grid = None
        group = 1 if self.stage == 'fragment' else 0
        declared = []

        def bind(number, words_, name, kind, **more):
            declared.append(f'@group({group}) @binding({number}) var{words_} {name}: {kind};')
            self.bindings.append(dict(binding=number, name=name, **more))

        for argument in entry.arguments:
            name, kind, marks = argument.name, plain(argument.type), argument.marks
            code = self.safe(name)
            if 'texture' in marks:
                _, sort, access = argument.type
                text = wgsl(argument.type)
                flat = sort.replace('texture', '').replace('depth', '').replace('_array', '-array')
                if access in ('write', 'read_write'):
                    form = STORAGE_FORMATS.get(f'{entry.name}.{name}', 'rgba16float')
                    text = f'texture_storage_{sort[7:]}<{form}, {access}>'
                    bind(32 + marks['texture'], '', code, text, sort='storageTexture', format=form, access=access, shape=flat)
                else:
                    bind(32 + marks['texture'], '', code, text, sort='texture', depth=sort.startswith('depth'), shape=flat)
                scope[name] = (code, argument.type, 'value')
            elif 'buffer' in marks:
                size, _ = layout(argument.type, self.p.structs)
                if argument.reference == '&' and 'constant' in argument.qualifiers:
                    if not is_simple(argument.type, self.p.structs):
                        raise TypeError(f'{entry.name}: {argument.type} is not fit for a uniform buffer')
                    self.need_struct(kind)
                    code = 'frame' if kind == 'Frame' else code
                    bind(marks['buffer'], '<uniform>', code, wgsl(kind), sort='uniform', size=max(size, 4))
                    scope[name] = (code, kind, 'value')
                else:
                    reads = 'const' in argument.qualifiers or 'constant' in argument.qualifiers
                    simple = is_simple(argument.type, self.p.structs)
                    self.need_struct(kind)
                    inner = 'atomic<u32>' if kind == 'atomic_uint' else wgsl(kind) if simple else \
                        f'array<u32, {size // 4}>'
                    bind(marks['buffer'], f'<storage, {"read" if reads else "read_write"}>', code, f'array<{inner}>',
                         sort='read' if reads else 'storage', size=size)
                    scope[name] = (code, ('buffer', kind), 'value') if simple else (code, argument.type, 'raw')
            elif 'thread_position_in_grid' in marks:
                grid = split(kind)[1]
                codes.append('@builtin(global_invocation_id) place_: vec3u')
                first.append(f'let {code} = place_{ {1: ".x", 2: ".xy", 3: ""}[grid] };'.replace('_ .', '_.').replace('_ ;', '_;'))
                scope[name] = (code, kind, 'value')
            else:
                builtin = {'vertex_id': 'vertex_index', 'instance_id': 'instance_index', 'front_facing': 'front_facing',
                           'position': 'position'}
                found = next((builtin[m] for m in marks if m in builtin), None)
                self.need_struct(kind)
                codes.append(f'@builtin({found}) {code}: {wgsl(kind)}' if found else f'{code}: {wgsl(kind)}')
                scope[name] = (code, kind, 'value')
            if name in self.now_changed and scope[name][2] == 'value' and 'buffer' not in marks:
                if 'thread_position_in_grid' in marks:
                    first[-1] = first[-1].replace('let', 'var', 1)
                else:
                    codes[-1] = codes[-1].replace(f'{code}:', f'{code}0:')
                    first.append(f'var {code} = {code}0;')
        if grid:
            bind(120, '<uniform>', 'gridSize', 'vec3u', sort='uniform', size=12)
            first.insert(0, 'if (any(place_ >= gridSize)) {\n    return;\n  }')
        self.names, self.pre = [scope], [[]]
        body = self.braces(entry.body)
        result = plain(entry.result)
        self.need_struct(result)
        ends = '' if result == 'void' else f' -> {wgsl(result)}'
        if result in ('float4', 'float'):
            ends = f' -> {"@builtin(position)" if self.stage == "vertex" else "@location(0)"} {wgsl(result)}'
        sizes = WORKGROUPS[grid] if grid else None
        stage = f'@compute @workgroup_size({", ".join(map(str, sizes))})' if grid else '@' + self.stage
        text = entry.token.before + [f'{stage} fn {entry.name}({", ".join(codes)}){ends} {{']
        text += ['  ' + line for line in first] + body[1:]
        for number, (name, settings) in enumerate(sorted(self.used.items())):
            compares = 'compare_func' in settings
            bind(96 + number, '', name, 'sampler_comparison' if compares else 'sampler', sort='sampler', settings=settings)
        # leave out what is handed over but never used
        everything = '\n'.join(text + self.output.get('functions', []))
        unused = {b['name'] for b in self.bindings if not re.search(
            r'\b' + b['name'] + r'\b', everything if b['name'] == 'frame' or b['sort'] == 'sampler' else '\n'.join(text))}
        self.bindings = [b for b in self.bindings if b['name'] not in unused]
        declared = [line for line in declared if re.search(r' (\w+):', line)[1] not in unused]
        parts = ['diagnostic(off, derivative_uniformity);']
        parts += self.output.get('structs', []) + ['\n'.join(declared)] + self.output.get('constants', [])
        parts += self.output.get('loaders', []) + self.output.get('functions', []) + ['\n'.join(text)]
        return dict(stage=self.stage, workgroup=sizes, bindings=self.bindings, code='\n\n'.join(parts) + '\n')


def translate(folder):
    text = '\n'.join(open(f).read() for f in sorted(glob.glob(os.path.join(folder, '*.metal'))))
    parsed = Parser(preprocess(text))
    parsed.file()
    result, problems = {}, []
    for name, function in parsed.functions.items():
        if function.role:
            try:
                result[name] = Writer(parsed, name).write()
            except (TypeError, AttributeError, KeyError, IndexError) as why:
                problems.append(f'{name}: {type(why).__name__} {why}')
    return result, problems


if __name__ == '__main__':
    made, wrong = translate(sys.argv[1])
    for line in wrong:
        print('PROBLEM', line)
    json.dump(made, open(sys.argv[2], 'w'), indent=1)
    print(len(made), 'shader functions translated')
    sys.exit(bool(wrong))
