# Сборка Читалки: pyinstaller chitalka.spec --noconfirm
# Результат: dist/Chitalka/Chitalka.exe. Затем один раз: dist\Chitalka\Chitalka.exe --register

from PyInstaller.utils.hooks import collect_data_files

# Читалке нужно только чтение книг. Всё для PDF и переносов остаётся Книговёрту.
UNUSED = [
    "fitz", "pymupdf", "pymupdf_layout", "pymupdf4llm", "onnxruntime", "numpy", "networkx", "reportlab",
    "pyphen", "yaml", "tabulate", "psutil", "sympy", "scipy", "pandas", "matplotlib", "tkinter", "PIL.ImageTk",
    "pytest", "IPython",
]

analysis = Analysis(
    ["packaging/chitalka_launcher.py"],
    pathex=["src"],
    datas=[
        ("src/chitalka/web", "chitalka/web"),
        ("src/knigovert/assets/fonts/PT_Serif-Web-Regular.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT_Serif-Web-Bold.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT_Serif-Web-Italic.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT_Serif-Web-BoldItalic.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT_Sans-Web-Regular.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT_Sans-Web-Bold.ttf", "knigovert/assets/fonts"),
        ("src/knigovert/assets/fonts/PT-OFL.txt", "knigovert/assets/fonts"),
        *collect_data_files("docx"),
    ],
    excludes=UNUSED,
)

archive = PYZ(analysis.pure)

program = EXE(
    archive,
    analysis.scripts,
    [],
    exclude_binaries=True,
    name="Chitalka",
    icon="src/chitalka/assets/icon.ico",
    console=False,
    upx=False,
)

COLLECT(program, analysis.binaries, analysis.datas, name="Chitalka", upx=False)
