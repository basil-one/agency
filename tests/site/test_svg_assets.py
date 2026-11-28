import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree


def validate_svg_assets(assets):
    paths = sorted(path for path in assets.rglob("*.svg") if path.is_file())
    favicon = assets / "images" / "favicon.svg"
    if favicon not in paths:
        raise FileNotFoundError(f"Expected SVG asset at {favicon}")
    for path in paths:
        if ElementTree.parse(path).getroot().tag != "{http://www.w3.org/2000/svg}svg":
            raise ValueError(f"{path} does not have an SVG root")


class SvgAssetTests(unittest.TestCase):
    def test_svg_assets_are_well_formed_xml(self):
        validate_svg_assets(Path(__file__).resolve().parents[2] / "assets")

    def test_missing_or_malformed_svg_assets_fail(self):
        with TemporaryDirectory() as temporary:
            assets = Path(temporary)
            with self.assertRaisesRegex(FileNotFoundError, "favicon.svg"):
                validate_svg_assets(assets)

            favicon = assets / "images" / "favicon.svg"
            favicon.parent.mkdir()
            favicon.write_text("<svg>", encoding="utf-8")
            with self.assertRaises(ElementTree.ParseError):
                validate_svg_assets(assets)

            favicon.write_text("<html/>", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "does not have an SVG root"):
                validate_svg_assets(assets)
