import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch, MagicMock

spec = importlib.util.spec_from_file_location(
    "baseline", Path(__file__).with_name("check-x86-64-baseline.py")
)
baseline = importlib.util.module_from_spec(spec)
spec.loader.exec_module(baseline)


def build_elf64(entry, section_specs):
    """Build a minimal valid little-endian ELF64 x86-64 binary with custom sections."""
    # section_specs: list of (name, sh_type, sh_addr, sh_align, data)
    shstrtab = bytearray(b"\0")
    entries = [("", 0, 0, 0, b"")] + list(section_specs)
    name_offsets = []
    for name, *_ in entries:
        if not name:
            name_offsets.append(0)
        else:
            name_offsets.append(len(shstrtab))
            shstrtab.extend(name.encode("utf-8") + b"\0")
    shstr_name_off = len(shstrtab)
    shstrtab.extend(b".shstrtab\0")
    entries.append((".shstrtab", 3, 0, 1, bytes(shstrtab)))
    name_offsets.append(shstr_name_off)

    body = bytearray(b"\0" * 64)
    shdrs = []
    for (name, sh_type, sh_addr, sh_align, data), name_off in zip(entries, name_offsets):
        if sh_type == 0:
            sh_offset = 0
            sh_size = 0
        else:
            if sh_align > 1:
                pad = (-len(body)) % sh_align
                body.extend(b"\0" * pad)
            sh_offset = len(body)
            sh_size = len(data)
            body.extend(data)
        shdrs.append(
            struct.pack(
                "<IIQQQQIIQQ",
                name_off,
                sh_type,
                0,
                sh_addr,
                sh_offset,
                sh_size,
                0,
                0,
                sh_align,
                0,
            )
        )

    pad = (-len(body)) % 8
    body.extend(b"\0" * pad)
    shoff = len(body)
    for shdr in shdrs:
        body.extend(shdr)

    e_ident = b"\x7fELF" + bytes([2, 1, 1, 0]) + b"\0" * 8
    header = struct.pack(
        "<16sHHIQQQIHHHHHH",
        e_ident,
        3,  # ET_DYN
        62,  # EM_X86_64
        1,
        entry,
        0,
        shoff,
        0,
        64,
        0,
        0,
        64,
        len(shdrs),
        len(shdrs) - 1,
    )
    body[:64] = header
    return bytes(body)


def build_gnu_isa_property_note(isa_mask):
    """Build a .note.gnu.property payload declaring GNU_PROPERTY_X86_ISA_1_NEEDED."""
    prop = struct.pack("<III", baseline.GNU_PROPERTY_X86_ISA_1_NEEDED, 4, isa_mask)
    prop += b"\0" * ((-len(prop)) % 8)
    name = b"GNU\0"
    name_padded = name + b"\0" * ((-len(name)) % 8)
    return struct.pack("<III", len(name), len(prop), baseline.NT_GNU_PROPERTY_TYPE_0) + name_padded + prop


def build_eh_frame(section_vaddr, fdes):
    """Build a minimal .eh_frame section with one zR CIE (pcrel|sdata4) and FDEs."""
    # CIE: version=1, aug="zR\0", code_align=1, data_align=-8 (0x78), ret_reg=16, aug_len=1, fde_enc=0x1b
    cie_body = struct.pack("<I", 0) + b"\x01zR\0\x01\x78\x10\x01\x1b"
    cie_body += b"\0" * ((-len(cie_body)) % 8)
    buf = bytearray(struct.pack("<I", len(cie_body)) + cie_body)
    for start, size in fdes:
        cie_id_offset = len(buf) + 4
        cie_pointer = cie_id_offset  # CIE starts at offset 0
        pc_begin_offset = len(buf) + 8
        rel_pc = start - (section_vaddr + pc_begin_offset)
        fde_body = struct.pack("<Iii", cie_pointer, rel_pc, size)
        fde_body += b"\0" * ((-len(fde_body)) % 8)
        buf.extend(struct.pack("<I", len(fde_body)) + fde_body)
    buf.extend(struct.pack("<I", 0))
    return bytes(buf)


class BaselineTests(unittest.TestCase):
    def test_mnemonic_classification(self):
        disallowed = [
            "vmovd",
            "vpinsrd",
            "vpunpcklqdq",
            "vmovdqu",
            "vextracti128",
            "vpbroadcastb",
            "vpmullq",
            "vzeroupper",
            "kmovw",
            "andn",
            "andnl",
            "andnq",
            "shlx",
            "shlxq",
            "shrxq",
            "mulx",
            "mulxq",
            "rorx",
            "rorxl",
            "bzhi",
            "bzhil",
            "pdepq",
            "pextl",
            "lzcnt",
            "lzcntl",
            "movbe",
            "adcxq",
            "adoxq",
            "popcnt",
            "popcntl",
            "crc32q",
        ]
        for op in disallowed:
            with self.subTest(disallowed=op):
                self.assertTrue(baseline.is_disallowed_mnemonic(op))

        allowed = [
            "mov",
            "movq",
            "movd",
            "movups",
            "punpckldq",
            "pxor",
            "xorps",
            "cpuid",
            "xgetbv",
            "tzcnt",
            "tzcntl",
            "tzcntq",
            "endbr64",
            "cmovel",
            "verr",
            "vmcall",
            "ret",
            "retq",
        ]
        for op in allowed:
            with self.subTest(allowed=op):
                self.assertFalse(baseline.is_disallowed_mnemonic(op))

    def test_parse_instruction_lines_gnu_and_llvm(self):
        cases = [
            # GNU objdump format
            ("  102de74:\tc5 f9 6e c2          \tvmovd  %edx,%xmm0", (0x102DE74, "vmovd", "%edx,%xmm0")),
            ("  100398f:\tc4 e2 18 f2 d2       \tandn   %edx,%r12d,%edx", (0x100398F, "andn", "%edx,%r12d,%edx")),
            ("  10ad04:\te9 07 31 f2 00       \tjmp    102de10 <.text+0xf85d90>", (0x10AD04, "jmp", "102de10 <.text+0xf85d90>")),
            ("  10af88:\tf3 c3                \trepz ret", (0x10AF88, "ret", "")),
            # LLVM objdump format
            (" 102deae: c4 e3 79 22 c7 01            \tvpinsrd\t$0x1, %edi, %xmm0, %xmm0", (0x102DEAE, "vpinsrd", "$0x1, %edi, %xmm0, %xmm0")),
            (" 102dec1: c5 f9 6c c1                  \tvpunpcklqdq\t%xmm1, %xmm0, %xmm0 # xmm0 = ...", (0x102DEC1, "vpunpcklqdq", "%xmm1, %xmm0, %xmm0")),
            (" 10105300e: f3 c3                      \trep\t\tretq", (0x10105300E, "retq", "")),
            # Continuation line containing only hex bytes must be ignored
            ("  102de6f:\tde de de ", None),
            ("00000000000a8080 <.text>:", None),
        ]
        for line, expected in cases:
            with self.subTest(line=line):
                self.assertEqual(baseline.parse_instruction_line(line), expected)

    def test_parse_direct_branch_targets(self):
        self.assertEqual(baseline.parse_direct_branch_target("jmp", "102de10 <.text+0xf85d90>"), ("jmp", 0x102DE10))
        self.assertEqual(baseline.parse_direct_branch_target("callq", "0x1003910 <.text+0xf5b890>"), ("call", 0x1003910))
        self.assertIsNone(baseline.parse_direct_branch_target("jmpq", "*%rax"))
        self.assertIsNone(baseline.parse_direct_branch_target("callq", "*0x15072b9(%rip)"))
        self.assertIsNone(baseline.parse_direct_branch_target("je", "0x102df50"))

    def test_gnu_property_note_checks(self):
        _, sections_ok = baseline.parse_elf64(
            build_elf64(
                0x1000,
                [
                    (".text", 1, 0x1000, 16, b"\xc3" * 16),
                    (".note.gnu.property", baseline.SHT_NOTE, 0x2000, 8, build_gnu_isa_property_note(0x1)),
                ],
            )
        )
        self.assertEqual(baseline.check_gnu_property_notes(sections_ok), [])

        _, sections_v3 = baseline.parse_elf64(
            build_elf64(
                0x1000,
                [
                    (".text", 1, 0x1000, 16, b"\xc3" * 16),
                    (".note.gnu.property", baseline.SHT_NOTE, 0x2000, 8, build_gnu_isa_property_note(0x7)),
                ],
            )
        )
        violations = baseline.check_gnu_property_notes(sections_v3)
        self.assertEqual(len(violations), 1)
        self.assertIn("x86-64-v3", violations[0])

    def test_eh_frame_parsing(self):
        eh_vaddr = 0x5000
        eh_data = build_eh_frame(eh_vaddr, [(0x1000, 0x20), (0x1100, 0x80)])
        _, sections = baseline.parse_elf64(
            build_elf64(
                0x1000,
                [
                    (".text", 1, 0x1000, 16, b"\xc3" * 0x200),
                    (".eh_frame", 1, eh_vaddr, 8, eh_data),
                ],
            )
        )
        ranges = baseline.parse_eh_frame_ranges(sections)
        self.assertEqual(ranges, [(0x1000, 0x1020), (0x1100, 0x1180)])
        self.assertEqual(baseline.find_eh_range(ranges, 0x1110), (0x1100, 0x1180))
        self.assertIsNone(baseline.find_eh_range(ranges, 0x1050))

    def test_check_binary_follows_init_array_thunk_and_catches_avx_bmi(self):
        eh_vaddr = 0x5000
        eh_data = build_eh_frame(eh_vaddr, [(0x1000, 0x10), (0x1100, 0x10), (0x1200, 0x40), (0x1300, 0x30)])
        elf_bytes = build_elf64(
            0x1000,
            [
                (".text", 1, 0x1000, 16, b"\x90" * 0x400),
                (".init_array", 14, 0x4000, 8, struct.pack("<Q", 0x1100)),
                (".eh_frame", 1, eh_vaddr, 8, eh_data),
            ],
        )

        disasm_clean = {
            0x1000: [(0x1000, "xorq", "%rbp, %rbp"), (0x1003, "retq", "")],
            0x1100: [(0x1100, "endbr64", ""), (0x1104, "jmp", "0x1200 <.text+0x200>")],
            0x1200: [
                (0x1200, "cpuid", ""),
                (0x1202, "movd", "%ecx, %xmm0"),
                (0x1206, "callq", "0x1300 <.text+0x300>"),
                (0x120B, "retq", ""),
            ],
            0x1300: [(0x1300, "tzcntl", "%eax, %edx"), (0x1305, "retq", "")],
        }
        disasm_v3 = dict(disasm_clean)
        disasm_v3[0x1200] = [
            (0x1200, "cpuid", ""),
            (0x1202, "vmovd", "%ecx, %xmm0"),
            (0x1206, "callq", "0x1300 <.text+0x300>"),
            (0x120B, "retq", ""),
        ]
        disasm_v3[0x1300] = [(0x1300, "andnl", "%edx, %r12d, %edx"), (0x1305, "retq", "")]

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, "bsk")
            path.write_bytes(elf_bytes)

            with patch.object(baseline, "disassemble_range", side_effect=lambda _p, s, _e, objdump_bin="objdump": disasm_clean[s]):
                inspected, violations = baseline.check_binary(path)
                self.assertEqual(inspected, 4)
                self.assertEqual(violations, [])

            with patch.object(baseline, "disassemble_range", side_effect=lambda _p, s, _e, objdump_bin="objdump": disasm_v3[s]):
                inspected, violations = baseline.check_binary(path)
                self.assertEqual(inspected, 4)
                self.assertEqual(len(violations), 2)
                self.assertIn("vmovd", violations[0])
                self.assertIn("andnl", violations[1])

    def test_check_compiler_baseline_macros(self):
        ok_proc = MagicMock(returncode=0, stdout="#define __x86_64__ 1\n#define __SSE2__ 1\n", stderr="")
        with patch.object(baseline.subprocess, "run", return_value=ok_proc):
            defined = baseline.check_compiler_baseline("musl-gcc", "-march=x86-64 -mtune=generic")
            self.assertIn("__SSE2__", defined)

        bad_proc = MagicMock(
            returncode=0,
            stdout="#define __x86_64__ 1\n#define __AVX2__ 1\n#define __BMI2__ 1\n",
            stderr="",
        )
        with patch.object(baseline.subprocess, "run", return_value=bad_proc):
            with self.assertRaises(ValueError) as ctx:
                baseline.check_compiler_baseline("musl-gcc", "")
            self.assertIn("__AVX2__", str(ctx.exception))
            self.assertIn("__BMI2__", str(ctx.exception))

    def test_release_workflow_pins_linux_x86_64_baseline(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/release-cli.yml").read_text(encoding="utf-8")
        self.assertIn("- target: x86_64-unknown-linux-musl\n            os: ubuntu-24.04", workflow)
        self.assertIn("CFLAGS_x86_64_unknown_linux_musl: -march=x86-64 -mtune=generic", workflow)
        self.assertIn("CXXFLAGS_x86_64_unknown_linux_musl: -march=x86-64 -mtune=generic", workflow)
        self.assertIn("scripts/check-x86-64-baseline.py", workflow)


if __name__ == "__main__":
    unittest.main()
