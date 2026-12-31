"""Count column boundaries, inverse positions and replacement spans.

The wire encodings are UTF-8 bytes, UTF-16 code units and UTF-32 scalars.
Our model enumerates every string through length four over representatives
of every scalar width, CR and LF. It compares direct scanning with a relation
defined by independently splitting the document and encoding every prefix.
"""
import re
from itertools import product


def width(text, bits):
    return len(text.encode(f"utf-{bits}" + ("" if bits == 8 else "-le"))) // (bits // 8)


def oracle(text, bits):
    lines = re.split(r"\r\n|\r|\n", text)
    starts = [0] + [s.end() for s in re.finditer(r"\r\n|\r|\n", text)]
    return {
        (i, width(line[:j], bits)): width(text[:starts[i] + j], 16)
        for i, line in enumerate(lines)
        for j in range(len(line) + 1)
    }


def scan(text, bits):
    offset = line = col = 0
    result = {(0, 0): 0}
    for i, c in enumerate(text):
        offset += 1 + (ord(c) > 0xffff)
        if text.startswith("\r\n", i):
            continue
        if c in "\r\n":
            line += 1
            col = 0
        elif bits == 8:
            col += 1 + (ord(c) >= 128) + (ord(c) >= 2048) + (ord(c) > 65535)
        else:
            col += 1 + (bits == 16 and ord(c) > 65535)
        result[(line, col)] = offset
    return result


def check():
    docs = positions = spans = 0
    for size in range(5):
        for chars in product("Aé界🐚\r\n", repeat=size):
            docs += 1
            text = "".join(chars)
            for bits in (8, 16, 32):
                expected = oracle(text, bits)
                actual = scan(text, bits)
                inverse = {offset: point for point, offset in actual.items()}
                if expected != actual or len(inverse) != len(actual):
                    raise AssertionError((text, bits, expected, actual))
                positions += len(actual)
                for start, end in product(actual, repeat=2):
                    if start <= end:
                        if actual[start] > actual[end]:
                            raise AssertionError((text, bits, start, end))
                        spans += 1
    print(f"{docs} documents, {positions} positions, {spans} half-open spans")


if __name__ == "__main__":
    check()
