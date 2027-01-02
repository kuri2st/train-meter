# -*- coding: utf-8 -*-
"""
docs/data のデータの中身からハッシュを作り、docs/sw.js の DATA_VERSION に書き込む。

アプリ (sw.js) はデータを画面のファイルとは別にキャッシュし、DATA_VERSION が変わったときだけ
取り直す。build_data.py・build_cities.py・build_routes.py の最後に自動で呼ばれる。データを手で直したときは、
これを単独で実行する (Spyder でこのファイルを実行)。
"""
import hashlib
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_FILES = ["rail.json", "types.json", "routes.json", "cities.json"]   # sw.js の DATA_FILES と同じ
SW = os.path.join(ROOT, "docs", "sw.js")


def data_hash():
    h = hashlib.sha1()
    for name in DATA_FILES:
        with open(os.path.join(ROOT, "docs", "data", name), "rb") as f:
            h.update(name.encode())
            h.update(f.read())
    return h.hexdigest()[:10]


def stamp():
    ver = data_hash()
    with open(SW, encoding="utf-8") as f:
        src = f.read()
    new, n = re.subn(r"const DATA_VERSION = '[^']*';", f"const DATA_VERSION = '{ver}';", src)
    if n != 1:
        raise RuntimeError("sw.js に DATA_VERSION の行が見つかりません")
    if new != src:
        with open(SW, "w", encoding="utf-8", newline="\n") as f:
            f.write(new)
        print(f"sw.js の DATA_VERSION を {ver} にしました (端末はデータを取り直す)")
    else:
        print(f"データは変わっていません (DATA_VERSION {ver})")
    return ver


if __name__ == "__main__":
    stamp()
