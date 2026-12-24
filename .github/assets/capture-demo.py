"""Re-record the public README demo using disposable loopback services."""
import io
import os
from pathlib import Path
import time
from urllib.parse import urlsplit

from PIL import Image
from playwright.sync_api import sync_playwright


def loopback_url(name):
    value = os.environ[name].rstrip("/")
    url = urlsplit(value)
    if (
        url.scheme != "http"
        or url.hostname != "127.0.0.1"
        or not url.port
        or url.username
        or url.password
        or url.query
        or url.fragment
    ):
        raise SystemExit(f"{name} must be a plain, credential-free 127.0.0.1 HTTP URL")
    return value


def main():
    app = loopback_url("GITDUPPY_DEMO_APP")
    origin = loopback_url("GITDUPPY_DEMO_ORIGIN")
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1200, "height": 660}, color_scheme="dark")
        page.goto(app + "/login", wait_until="networkidle")
        page.locator("#email").fill(os.environ["GITDUPPY_DEMO_EMAIL"])
        page.locator("#password").fill(os.environ["GITDUPPY_DEMO_PASSWORD"])
        page.get_by_role("button", name="Sign In").click()
        page.wait_for_url(app + "/dashboard", timeout=15000)
        page.goto(app + "/repos", wait_until="networkidle")
        page.get_by_text("No repositories found.", exact=True).wait_for(timeout=10000)
        page.get_by_role("button", name="Add Repository").click()
        page.locator("#add-repo-name").fill("demo-mirror")
        page.locator("#add-repo-url").fill(origin)
        for option in ("wiki", "lfs", "issues", "prs", "releases"):
            page.locator(f"#add-repo-{option}").uncheck()
        first = page.screenshot()
        page.get_by_role("button", name="Create", exact=True).click()
        page.get_by_text("demo-mirror", exact=True).first.click()
        page.wait_for_url(app + "/repos/*", timeout=10000)
        repo_id = urlsplit(page.url).path.rsplit("/", 1)[-1]
        page.get_by_role("button", name="Sync Now").click()
        for _ in range(24):
            if page.request.get(f"{app}/api/v1/repositories/{repo_id}/tree?ref=main").ok:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("The synthetic repository did not sync")
        page.reload(wait_until="domcontentloaded")
        sample = page.get_by_text("README.md", exact=True).first
        sample.wait_for(timeout=9000)
        second = page.screenshot()
        sample.click()
        page.locator("#fc-content").get_by_text("synthetic commit", exact=False).wait_for()
        third = page.screenshot()
        browser.close()

    frames = [Image.open(io.BytesIO(raw)).convert("RGB") for raw in (first, second, third)]
    buf = io.BytesIO()
    frames[0].save(
        buf, format="WEBP", save_all=True, append_images=frames[1:],
        duration=[3700, 3200, 5100], loop=0, quality=78, method=6,
    )
    if len(buf.getvalue()) >= 1_000_000:
        raise RuntimeError("Demo exceeds the README size budget")
    Path(__file__).with_name("demo.webp").write_bytes(buf.getvalue())


if __name__ == "__main__":
    main()
