#!/usr/bin/env python3
"""Verify that Linux x86_64 musl builds stay compatible with baseline x86-64 CPUs.

Uses only the Python standard library and objdump. Designed to catch toolchain
regressions such as Ubuntu 26.04's amd64v3 GCC defaulting to -march=x86-64-v3,
which compiles C dependencies (including startup constructors like
OPENSSL_cpuid_setup) with unguarded AVX/AVX2/BMI2 instructions that SIGILL on
pre-Haswell CPUs (e.g. Intel Xeon E5-2609).
"""
import argparse
import os
from pathlib import Path
import re
import shlex
import struct
import subprocess
import sys

ELF_MAGIC = b"\x7fELF"
ELFCLASS64 = 2
ELFDATA2LSB = 1
EM_X86_64 = 62
SHT_NOTE = 7
NT_GNU_PROPERTY_TYPE_0 = 5
GNU_PROPERTY_X86_ISA_1_NEEDED = 0xC0008002

X86_ISA_1_FLAGS = (
    (1 << 0, "x86-64-baseline"),
    (1 << 1, "x86-64-v2"),
    (1 << 2, "x86-64-v3"),
    (1 << 3, "x86-64-v4"),
)
DISALLOWED_ISA_1_MASK = (1 << 1) | (1 << 2) | (1 << 3)

DISALLOWED_COMPILER_MACROS = frozenset({
    "__SSE3__",
    "__SSSE3__",
    "__SSE4_1__",
    "__SSE4_2__",
    "__POPCNT__",
    "__AVX__",
    "__AVX2__",
    "__AVX512F__",
    "__BMI__",
    "__BMI2__",
    "__FMA__",
    "__F16C__",
    "__LZCNT__",
    "__MOVBE__",
    "__ADX__",
})

LEGACY_V_MNEMONICS = frozenset({
    "verr",
    "verw",
    "vmcall",
    "vmclear",
    "vmfunc",
    "vmlaunch",
    "vmload",
    "vmmcall",
    "vmptrld",
    "vmptrst",
    "vmread",
    "vmresume",
    "vmrun",
    "vmsave",
    "vmwrite",
    "vmxoff",
    "vmxon",
})

# Non-baseline integer/SIMD mnemonics (checked after stripping b/w/l/q suffix).
# Deliberately excludes `tzcnt` (F3 0F BC executes as `bsf` on pre-BMI1 CPUs)
# and `endbr64` (F3 0F 1E FA executes as NOP on pre-CET CPUs).
DISALLOWED_BASE_MNEMONICS = frozenset({
    # BMI1 (excluding backwards-compatible tzcnt)
    "andn",
    "bextr",
    "blsi",
    "blsmsk",
    "blsr",
    # BMI2
    "bzhi",
    "mulx",
    "pdep",
    "pext",
    "rorx",
    "sarx",
    "shlx",
    "shrx",
    # ABM / x86-64-v3 / ADX
    "lzcnt",
    "movbe",
    "adcx",
    "adox",
    # SSE4.2 / x86-64-v2
    "popcnt",
    "crc32",
    "pcmpestri",
    "pcmpestrm",
    "pcmpistri",
    "pcmpistrm",
})

AVX512_MASK_PREFIXES = (
    "kadd",
    "kand",
    "kmov",
    "knot",
    "kor",
    "kshift",
    "ktest",
    "kunpck",
    "kxor",
)

INSN_PREFIXES = frozenset({
    "addr32",
    "bnd",
    "cs",
    "data16",
    "ds",
    "es",
    "fs",
    "gs",
    "lock",
    "notrack",
    "rep",
    "repe",
    "repne",
    "repnz",
    "repz",
    "rex",
    "ss",
})

INSN_RE = re.compile(
    r"^\s*([0-9a-fA-F]+):\s+(?:[0-9a-fA-F]{2}\s+)+\s*(.+?)\s*$"
)
DIRECT_TARGET_RE = re.compile(r"^(?:0x)?([0-9a-fA-F]+)(?:\s|<|$)")
DEFINE_RE = re.compile(r"^#define\s+([A-Za-z_][A-Za-z0-9_]*)\b")


def is_disallowed_mnemonic(mnemonic):
    """Return True if an x86-64 AT&T mnemonic requires instructions above baseline x86-64."""
    op = mnemonic.lower()
    if op.startswith("v") and op not in LEGACY_V_MNEMONICS:
        return True
    if op.startswith(AVX512_MASK_PREFIXES):
        return True
    if op in DISALLOWED_BASE_MNEMONICS:
        return True
    if len(op) > 2 and op[-1] in ("b", "w", "l", "q") and op[:-1] in DISALLOWED_BASE_MNEMONICS:
        return True
    return False


def parse_instruction_line(line):
    """Parse an objdump disassembly line into (addr, mnemonic, operands) or None."""
    match = INSN_RE.match(line)
    if not match:
        return None
    addr = int(match.group(1), 16)
    rest = match.group(2)
    # Strip trailing comment (# ...).
    rest = rest.split("#", 1)[0].strip()
    if not rest:
        return None
    parts = rest.split()
    if all(len(t) == 2 and all(c in "0123456789abcdefABCDEF" for c in t) for t in parts):
        return None
    idx = 0
    while idx < len(parts) and (parts[idx].lower() in INSN_PREFIXES or parts[idx].lower().startswith("rex.")):
        idx += 1
    if idx >= len(parts):
        return None
    mnemonic = parts[idx].lower()
    if not mnemonic[0].isalpha():
        return None
    operands = " ".join(parts[idx + 1 :])
    return addr, mnemonic, operands


def parse_direct_branch_target(mnemonic, operands):
    """If mnemonic is a direct jmp/call, return (kind, target_addr), else None."""
    if mnemonic in ("jmp", "jmpq"):
        kind = "jmp"
    elif mnemonic in ("call", "callq"):
        kind = "call"
    else:
        return None
    operands = operands.strip()
    if not operands or operands.startswith(("*", "%")):
        return None
    match = DIRECT_TARGET_RE.match(operands)
    if not match:
        return None
    return kind, int(match.group(1), 16)


def parse_elf64(data):
    """Parse an ELF64 little-endian x86-64 binary's entry point and sections."""
    if len(data) < 64 or data[:4] != ELF_MAGIC:
        raise ValueError("Not an ELF binary")
    if data[4] != ELFCLASS64 or data[5] != ELFDATA2LSB:
        raise ValueError("Expected 64-bit little-endian ELF binary")
    e_machine = struct.unpack_from("<H", data, 18)[0]
    if e_machine != EM_X86_64:
        raise ValueError(f"Expected EM_X86_64 ({EM_X86_64}), found e_machine={e_machine}")
    e_entry, _e_phoff, e_shoff = struct.unpack_from("<QQQ", data, 24)
    e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHH", data, 58)
    if e_shoff == 0 or e_shnum == 0 or e_shstrndx >= e_shnum:
        raise ValueError("ELF binary is missing section headers")

    def read_shdr(index):
        offset = e_shoff + index * e_shentsize
        return struct.unpack_from("<IIQQQQIIQQ", data, offset)

    shstr = read_shdr(e_shstrndx)
    strtab = data[shstr[4] : shstr[4] + shstr[5]]

    sections = {}
    for index in range(e_shnum):
        sh_name, sh_type, sh_flags, sh_addr, sh_offset, sh_size, _, _, sh_addralign, sh_entsize = read_shdr(index)
        end = strtab.find(b"\0", sh_name)
        name = strtab[sh_name:end].decode("utf-8", errors="replace") if end != -1 else ""
        sections[name] = {
            "name": name,
            "type": sh_type,
            "flags": sh_flags,
            "addr": sh_addr,
            "offset": sh_offset,
            "size": sh_size,
            "align": sh_addralign,
            "entsize": sh_entsize,
            "data": data[sh_offset : sh_offset + sh_size] if sh_type != 8 else b"",
        }
    return e_entry, sections


def check_gnu_property_notes(sections):
    """Return any x86-64 ISA requirements above baseline from GNU property notes."""
    violations = []
    for section in sections.values():
        if section["type"] != SHT_NOTE:
            continue
        blob = section["data"]
        align = max(section["align"], 4)
        pos = 0
        while pos + 12 <= len(blob):
            namesz, descsz, note_type = struct.unpack_from("<III", blob, pos)
            pos += 12
            name = blob[pos : pos + namesz]
            pos += (namesz + align - 1) & ~(align - 1)
            desc = blob[pos : pos + descsz]
            pos += (descsz + align - 1) & ~(align - 1)
            if name != b"GNU\0" or note_type != NT_GNU_PROPERTY_TYPE_0:
                continue
            p = 0
            while p + 8 <= len(desc):
                pr_type, pr_datasz = struct.unpack_from("<II", desc, p)
                p += 8
                pr_data = desc[p : p + pr_datasz]
                p += (pr_datasz + 7) & ~7
                if pr_type == GNU_PROPERTY_X86_ISA_1_NEEDED and len(pr_data) >= 4:
                    mask = struct.unpack_from("<I", pr_data, 0)[0]
                    bad = mask & DISALLOWED_ISA_1_MASK
                    if bad:
                        names = [label for bit, label in X86_ISA_1_FLAGS if bad & bit]
                        violations.append(
                            f"{section['name']} requires non-baseline x86 ISA: {', '.join(names)} (mask=0x{mask:x})"
                        )
    return violations


def _read_uleb128(buf, pos):
    result = 0
    shift = 0
    while pos < len(buf):
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if (byte & 0x80) == 0:
            return result, pos
        shift += 7
    raise ValueError("Truncated ULEB128 in .eh_frame")


def _read_sleb128(buf, pos):
    result = 0
    shift = 0
    byte = 0
    while pos < len(buf):
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        shift += 7
        if (byte & 0x80) == 0:
            break
    if shift < 64 and (byte & 0x40):
        result |= -(1 << shift)
    return result, pos


def _read_eh_pointer(buf, pos, enc, base_vaddr, apply_rel=True):
    """Decode a DWARF EH encoded pointer from buf at pos."""
    if enc == 0xFF:  # DW_EH_PE_omit
        return None, pos
    fmt = enc & 0x0F
    rel = enc & 0x70
    here = base_vaddr + pos
    if fmt in (0x00, 0x04):  # absptr / udata8 (ELF64)
        val = struct.unpack_from("<Q", buf, pos)[0]
        pos += 8
    elif fmt == 0x01:  # uleb128
        val, pos = _read_uleb128(buf, pos)
    elif fmt == 0x02:  # udata2
        val = struct.unpack_from("<H", buf, pos)[0]
        pos += 2
    elif fmt == 0x03:  # udata4
        val = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
    elif fmt == 0x09:  # sleb128
        val, pos = _read_sleb128(buf, pos)
    elif fmt == 0x0A:  # sdata2
        val = struct.unpack_from("<h", buf, pos)[0]
        pos += 2
    elif fmt == 0x0B:  # sdata4
        val = struct.unpack_from("<i", buf, pos)[0]
        pos += 4
    elif fmt == 0x0C:  # sdata8
        val = struct.unpack_from("<q", buf, pos)[0]
        pos += 8
    else:
        raise ValueError(f"Unsupported .eh_frame pointer format 0x{enc:02x}")
    if apply_rel:
        if rel == 0x10:  # DW_EH_PE_pcrel
            val = (here + val) & 0xFFFFFFFFFFFFFFFF
        elif rel != 0x00:
            raise ValueError(f"Unsupported .eh_frame pointer relativity 0x{enc:02x}")
    return val, pos


def parse_eh_frame_ranges(sections):
    """Extract sorted (start, end) function address ranges from .eh_frame FDEs."""
    section = sections.get(".eh_frame")
    if not section or not section["data"]:
        return []
    buf = section["data"]
    base = section["addr"]
    cies = {}
    ranges = []
    pos = 0
    while pos + 4 <= len(buf):
        record_start = pos
        length = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
        if length == 0:
            break
        if length == 0xFFFFFFFF:
            length = struct.unpack_from("<Q", buf, pos)[0]
            pos += 8
        record_end = pos + length
        if record_end > len(buf):
            break
        cie_id_pos = pos
        cie_id = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
        if cie_id == 0:
            version = buf[pos]
            pos += 1
            nul = buf.find(b"\0", pos, record_end)
            if nul == -1:
                pos = record_end
                continue
            aug = buf[pos:nul].decode("ascii", errors="ignore")
            pos = nul + 1
            _, pos = _read_uleb128(buf, pos)  # code alignment factor
            _, pos = _read_sleb128(buf, pos)  # data alignment factor
            if version == 1:
                pos += 1
            else:
                _, pos = _read_uleb128(buf, pos)
            fde_enc = 0x00
            if aug.startswith("z"):
                _aug_len, pos = _read_uleb128(buf, pos)
                for ch in aug[1:]:
                    if ch == "L":
                        pos += 1
                    elif ch == "P":
                        p_enc = buf[pos]
                        pos += 1
                        _, pos = _read_eh_pointer(buf, pos, p_enc, base, apply_rel=False)
                    elif ch == "R":
                        fde_enc = buf[pos]
                        pos += 1
                    elif ch == "S":
                        pass
            cies[record_start] = fde_enc
        else:
            cie_offset = cie_id_pos - cie_id
            fde_enc = cies.get(cie_offset)
            if fde_enc is not None:
                try:
                    pc_begin, pos = _read_eh_pointer(buf, pos, fde_enc, base, apply_rel=True)
                    pc_range, pos = _read_eh_pointer(buf, pos, fde_enc & 0x0F, base, apply_rel=False)
                    if pc_begin is not None and pc_begin > 0 and pc_range and pc_range > 0:
                        ranges.append((pc_begin, pc_begin + pc_range))
                except ValueError:
                    pass
        pos = record_end
    ranges.sort()
    return ranges


def find_eh_range(ranges, addr):
    """Return the (start, end) FDE containing addr, or None."""
    lo, hi = 0, len(ranges) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        start, end = ranges[mid]
        if addr < start:
            hi = mid - 1
        elif addr >= end:
            lo = mid + 1
        else:
            return start, end
    return None


def read_pointer_array(section):
    """Read non-null 64-bit function pointers from .init_array / .preinit_array."""
    if not section or not section["data"]:
        return []
    ptrs = []
    data = section["data"]
    for offset in range(0, len(data) - (len(data) % 8), 8):
        ptr = struct.unpack_from("<Q", data, offset)[0]
        if ptr not in (0, 0xFFFFFFFFFFFFFFFF):
            ptrs.append(ptr)
    return ptrs


def disassemble_range(binary_path, start, stop, objdump_bin="objdump"):
    """Disassemble [start, stop) using objdump and yield (addr, mnemonic, operands)."""
    result = subprocess.run(
        [
            objdump_bin,
            "-d",
            f"--start-address=0x{start:x}",
            f"--stop-address=0x{stop:x}",
            str(binary_path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    insns = []
    for line in result.stdout.splitlines():
        parsed = parse_instruction_line(line)
        if parsed is not None:
            insns.append(parsed)
    return insns


def inspect_startup_code(binary_path, e_entry, sections, objdump_bin="objdump", max_depth=2):
    """Disassemble unconditional startup code (.preinit_array, .init_array, _start) and direct callees."""
    text = sections.get(".text")
    if not text:
        raise ValueError("ELF binary is missing .text section")
    text_start = text["addr"]
    text_end = text["addr"] + text["size"]
    eh_ranges = parse_eh_frame_ranges(sections)

    queue = []
    for sec_name in (".preinit_array", ".init_array"):
        for ptr in read_pointer_array(sections.get(sec_name)):
            if text_start <= ptr < text_end:
                queue.append((ptr, 0, f"{sec_name}[0x{ptr:x}]"))
    if text_start <= e_entry < text_end:
        queue.append((e_entry, 0, f"_start[0x{e_entry:x}]"))

    visited = set()
    violations = []
    inspected = 0

    while queue:
        func_addr, depth, origin = queue.pop(0)
        if func_addr in visited:
            continue
        visited.add(func_addr)

        eh_range = find_eh_range(eh_ranges, func_addr)
        if eh_range is not None:
            start, stop = func_addr, min(eh_range[1], text_end)
            bounded = True
        else:
            start, stop = func_addr, min(func_addr + 0x200, text_end)
            bounded = False

        insns = disassemble_range(binary_path, start, stop, objdump_bin=objdump_bin)
        inspected += 1
        for insn_addr, mnemonic, operands in insns:
            if is_disallowed_mnemonic(mnemonic):
                violations.append(
                    f"0x{insn_addr:x} ({origin}): disallowed non-baseline instruction `{mnemonic} {operands}`".rstrip()
                )
            branch = parse_direct_branch_target(mnemonic, operands)
            if branch is not None:
                kind, target = branch
                if text_start <= target < text_end:
                    # Unconditional tail jumps / thunks (e.g. `endbr64; jmp OPENSSL_cpuid_setup`)
                    # don't consume depth; direct calls follow up to max_depth.
                    func_lo, func_hi = eh_range if eh_range is not None else (start, stop)
                    outside_func = not (func_lo <= target < func_hi)
                    if kind == "jmp" and outside_func and target not in visited:
                        queue.append((target, depth, f"{origin}->jmp(0x{target:x})"))
                    elif kind == "call" and depth < max_depth and target not in visited:
                        queue.append((target, depth + 1, f"{origin}->call(0x{target:x})"))
            if not bounded and mnemonic in ("ret", "retq", "ud2"):
                break
            if not bounded and branch is not None and branch[0] == "jmp":
                if not (start <= branch[1] < stop):
                    break

    return inspected, violations


def check_compiler_baseline(compiler, cflags=""):
    """Verify that `<compiler> <cflags>` does not predefine non-baseline x86-64 macros."""
    cmd = [compiler, *shlex.split(cflags), "-dM", "-E", "-x", "c", os.devnull]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(
            f"Compiler probe failed ({' '.join(cmd)}): {result.stderr.strip() or result.stdout.strip()}"
        )
    defined = set()
    for line in result.stdout.splitlines():
        match = DEFINE_RE.match(line)
        if match:
            defined.add(match.group(1))
    bad = sorted(defined & DISALLOWED_COMPILER_MACROS)
    if bad:
        raise ValueError(
            f"Compiler `{compiler}` with flags `{cflags}` predefines non-baseline x86-64 feature macros: {', '.join(bad)}"
        )
    return defined


def check_binary(binary_path, objdump_bin="objdump"):
    """Verify that an ELF64 x86-64 binary targets baseline x86-64."""
    data = Path(binary_path).read_bytes()
    e_entry, sections = parse_elf64(data)
    violations = []
    violations.extend(check_gnu_property_notes(sections))
    inspected, startup_violations = inspect_startup_code(
        binary_path, e_entry, sections, objdump_bin=objdump_bin
    )
    violations.extend(startup_violations)
    if inspected == 0:
        raise ValueError(f"No startup functions were inspected in {binary_path}")
    return inspected, violations


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", nargs="?", help="Path to x86_64 ELF binary to inspect")
    parser.add_argument("--objdump", default="objdump", help="objdump executable to invoke")
    parser.add_argument("--check-compiler", help="Probe a C compiler's predefined macros for baseline x86-64")
    parser.add_argument("--cflags", default="", help="Extra CFLAGS passed when probing --check-compiler")
    args = parser.parse_args(argv)

    if not args.binary and not args.check_compiler:
        parser.error("Provide a binary path and/or --check-compiler")

    if args.check_compiler:
        try:
            check_compiler_baseline(args.check_compiler, args.cflags)
        except (RuntimeError, ValueError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
        print(
            f"Compiler baseline check passed: `{args.check_compiler}` with `{args.cflags or '(default flags)'}`"
        )

    if args.binary:
        try:
            inspected, violations = check_binary(args.binary, objdump_bin=args.objdump)
        except (OSError, ValueError, subprocess.CalledProcessError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
        if violations:
            print(
                f"ERROR: {args.binary} is NOT compatible with baseline x86-64 CPUs "
                f"({len(violations)} violation(s) found):",
                file=sys.stderr,
            )
            for item in violations[:25]:
                print(f"  - {item}", file=sys.stderr)
            if len(violations) > 25:
                print(f"  ... and {len(violations) - 25} more", file=sys.stderr)
            return 1
        print(
            f"Baseline x86-64 binary check passed: {args.binary} "
            f"(inspected {inspected} startup function(s), 0 violations)"
        )

    return 0


if __name__ == "__main__":
    sys.exit(main())
