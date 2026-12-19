"""video_file_size helper extracted from shipped runner source via AST."""
import ast, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace

SRC = Path(__file__).resolve().parent.parent / "runner" / "bot_runner.py"
tree = ast.parse(SRC.read_text(encoding="utf-8"))
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "video_file_size")
ns = {"Path": Path}
exec(compile(ast.Module(body=[fn], type_ignores=[]), str(SRC), "exec"), ns)
video_file_size = ns["video_file_size"]
MB = 1024 * 1024

class T(unittest.TestCase):
    def test_telegram_file_size_wins(self):
        msg = SimpleNamespace(video=SimpleNamespace(file_size=450 * MB))
        self.assertEqual(video_file_size(msg, "/nonexistent"), 450 * MB)
    def test_local_fallback_and_unknown(self):
        with tempfile.NamedTemporaryFile(delete=False) as f:
            f.write(b"x" * 12345); path = f.name
        msg = SimpleNamespace(video=SimpleNamespace(file_size=None))
        self.assertEqual(video_file_size(msg, path), 12345)
        self.assertEqual(video_file_size(None, None), 0)
        self.assertEqual(video_file_size(msg, "/nonexistent"), 0)

if __name__ == "__main__":
    unittest.main()
