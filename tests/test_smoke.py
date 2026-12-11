"""Smoke test: the src-layout package installs and imports cleanly."""


def test_package_imports():
    import camera_viewer

    assert camera_viewer.__version__
