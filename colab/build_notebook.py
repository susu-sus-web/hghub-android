import base64
import io
import json
import tarfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w:gz") as tf:
    for p in sorted((root / "dist").rglob("*")):
        if p.is_file():
            tf.add(p, arcname=str(p.relative_to(root / "dist")).replace("\\", "/"))

dist_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
server_b64 = base64.b64encode((root / "colab" / "server.py").read_bytes()).decode("ascii")

code = f'''import base64, io, os, re, subprocess, sys, tarfile, time, urllib.request
from pathlib import Path

subprocess.run(["pkill", "-f", "/content/hghub-web/server.py"], check=False)
subprocess.run(["pkill", "-f", "cloudflared.*8765"], check=False)
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "aiohttp", "pycryptodome", "qrcode"])

work = Path("/content/hghub-web")
dist_dir = work / "dist"
dist_dir.mkdir(parents=True, exist_ok=True)

dist_bytes = base64.b64decode("{dist_b64}")
with tarfile.open(fileobj=io.BytesIO(dist_bytes), mode="r:gz") as tf:
    try:
        tf.extractall(dist_dir, filter="data")
    except TypeError:
        tf.extractall(dist_dir)

(work / "server.py").write_bytes(base64.b64decode("{server_b64}"))

cf_bin = Path("/usr/local/bin/cloudflared")
if not cf_bin.exists():
    urllib.request.urlretrieve(
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
        str(cf_bin),
    )
    os.chmod(cf_bin, 0o755)

env = os.environ.copy()
env["HGHUB_DIST_DIR"] = str(dist_dir)
env["PORT"] = "8765"
srv = subprocess.Popen([sys.executable, str(work / "server.py")], env=env)
time.sleep(2)

tunnel = subprocess.Popen(
    [str(cf_bin), "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8765"],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
)

public_url = None
for line in tunnel.stdout:
    m = re.search(r"https://[a-zA-Z0-9-]+\\.trycloudflare\\.com", line)
    if m:
        public_url = m.group(0)
        break

if public_url:
    print("\\n========================================")
    print("HGhub 网页版已启动！直接用手机或电脑打开：")
    print(public_url)
    print("========================================\\n")
    try:
        import qrcode
        from IPython.display import display
        display(qrcode.make(public_url))
    except Exception:
        pass
else:
    print("隧道启动失败，请重试运行此单元格。")

try:
    srv.wait()
except KeyboardInterrupt:
    tunnel.terminate()
    srv.terminate()
'''

nb = {
    "nbformat": 4,
    "nbformat_minor": 0,
    "metadata": {
        "colab": {"provenance": []},
        "kernelspec": {"name": "python3", "display_name": "Python 3"},
        "language_info": {"name": "python"},
    },
    "cells": [
        {
            "cell_type": "markdown",
            "metadata": {},
            "source": [
                "# HGhub 网页版（Google Colab 一键运行）\n",
                "\n",
                "点击下方代码格左侧的 **▶ 运行按钮**，等待约 10 秒后会输出一个 `https://xxx.trycloudflare.com` 链接和二维码，手机或电脑直接打开即可在线观看。",
            ],
        },
        {
            "cell_type": "code",
            "execution_count": None,
            "metadata": {"cellView": "form"},
            "outputs": [],
            "source": [line + "\n" for line in code.splitlines()],
        },
    ],
}

out_nb = root / "colab" / "HGhub_Colab.ipynb"
out_nb.write_text(json.dumps(nb, ensure_ascii=False, indent=1), encoding="utf-8")
print("Generated:", out_nb, out_nb.stat().st_size, "bytes")
