# -*- coding: utf-8 -*-
"""
train-meter 沿線の市区町村データ作成スクリプト

入力:
  docs/data/rail.json              路線データ (build_data.py の出力)
  raw/N03-20250101_GML.zip         国土数値情報 行政区域 (fetch_raw.py で取得。展開はしない)
出力:
  docs/data/cities.json            アプリが読むデータ
    names: [[都道府県名, 市区町村名], ...]
    paths: rail.json の paths と同じ順。[開始 m, names の番号, 開始 m, 番号, ...]
           (次の開始 m までがその市区町村。番号 -1 は海の上・海底)

線路を一定の間隔で刻んだ点が、どの市区町村の多角形に入るかを調べる。
rail.json のパスの順番と距離に合わせて作るので、build_data.py を実行したら、これも実行し直すこと。

Spyder で実行する想定。
"""
import json
import os
import struct
import zipfile

import numpy as np
from scipy.spatial import cKDTree

from build_data import RAW, ROOT, resample, to_xy

RAIL = os.path.join(ROOT, "docs", "data", "rail.json")
OUT = os.path.join(ROOT, "docs", "data", "cities.json")
N03_ZIP = os.path.join(RAW, "N03-20250101_GML.zip")
N03_NAME = "N03-20250101"

STEP_M = 20.0        # 線路を刻む間隔 [m]
MIN_RUN_M = 60.0     # これより短い市区町村は前後に含める (境界の線が線路と重なる所で細かく入れ替わるため) [m]
SHORE_M = 500.0      # どの市区町村にも入らない点は、岸がこの距離以内なら最寄りの市区町村とみなす (運河の上など) [m]
SEA_FILL_M = 1500.0  # どの市区町村にも入らない区間がこれより短ければ前後で埋める (河口・運河の橋など) [m]


def load_paths():
    """rail.json のパスを経緯度の折れ線 (N,2) のリストにする"""
    with open(RAIL, encoding="utf-8") as f:
        js = json.load(f)
    out = []
    for p in js["paths"]:
        fc = np.cumsum(np.asarray(p["c"]).reshape(-1, 2), axis=0) / js["scale"]
        out.append(fc)
    return out


def load_names(z):
    """dbf から、多角形ごとの (都道府県名, 市区町村名)。政令指定都市は区まで付ける"""
    b = z.read(N03_NAME + ".dbf")
    n, head, rec = struct.unpack("<IHH", b[4:12])
    fields, pos, off = {}, 32, 1
    while b[pos] != 0x0D:
        name = b[pos:pos + 11].split(b"\0")[0].decode()
        fields[name] = (off, off + b[pos + 16])
        off += b[pos + 16]
        pos += 32

    def get(i, name):
        a, e = fields[name]
        o = head + i * rec
        return b[o + a:o + e].decode("utf-8").strip("\0 ")

    # 都道府県 / 市区町村 / 政令指定都市の区 (所属未定地は市区町村名が「所属未定地」)
    return [(get(i, "N03_001"), get(i, "N03_004") + get(i, "N03_005")) for i in range(n)]


def iter_polygons(z):
    """shp の多角形を順に (番号, 範囲, 輪の始まり, 座標) で返す"""
    b = z.read(N03_NAME + ".shp")
    pos, i = 100, 0
    while pos < len(b):
        size = struct.unpack(">i", b[pos + 4:pos + 8])[0] * 2
        o = pos + 8
        if struct.unpack("<i", b[o:o + 4])[0] != 0:
            box = struct.unpack("<4d", b[o + 4:o + 36])
            n_part, n_pt = struct.unpack("<2i", b[o + 36:o + 44])
            parts = np.frombuffer(b, "<i4", n_part, o + 44)
            xy = np.frombuffer(b, "<f8", n_pt * 2, o + 44 + 4 * n_part).reshape(-1, 2)
            yield i, box, parts, xy
        pos = o + size
        i += 1


def points_in_polygon(px, py, parts, xy):
    """点 (py の昇順) が多角形に入るか。東へ伸ばした線が辺を横切る回数が奇数なら中 (穴もこれで除かれる)"""
    keep = np.ones(len(xy) - 1, dtype=bool)
    keep[parts[1:] - 1] = False                       # 輪と輪のつなぎ目は辺ではない
    a, b = xy[:-1][keep], xy[1:][keep]
    lo = np.searchsorted(py, np.minimum(a[:, 1], b[:, 1]), side="left")
    hi = np.searchsorted(py, np.maximum(a[:, 1], b[:, 1]), side="left")
    cnt = hi - lo
    e = np.repeat(np.arange(len(a)), cnt)             # 辺と、その緯度の範囲にある点の組
    k = np.arange(len(e)) - np.repeat(np.cumsum(cnt) - cnt, cnt) + lo[e]
    t = (py[k] - a[e, 1]) / (b[e, 1] - a[e, 1])
    cross = a[e, 0] + t * (b[e, 0] - a[e, 0]) > px[k]
    return np.bincount(k[cross], minlength=len(px)) % 2 == 1


def to_runs(s, c):
    """点ごとの番号を [開始 m, 終了 m, 番号] の並びにする。境目は点と点の中間"""
    cut = np.flatnonzero(np.diff(c)) + 1
    st = np.concatenate([[0], cut])
    edge = np.concatenate([[s[0]], (s[cut - 1] + s[cut]) / 2, [s[-1]]])
    return [[float(edge[i]), float(edge[i + 1]), int(c[st[i]])] for i in range(len(st))]


def clean_runs(runs):
    """短い海の区間と、ごく短い市区町村を、短いものから順に隣 (長い方) に含める"""
    def limit(r):
        return SEA_FILL_M if r[2] < 0 else MIN_RUN_M
    while len(runs) > 1:
        cand = [i for i, r in enumerate(runs) if r[1] - r[0] < limit(r)]
        if not cand:
            break
        i = min(cand, key=lambda k: runs[k][1] - runs[k][0])
        side = [j for j in (i - 1, i + 1) if 0 <= j < len(runs)]
        j = max(side, key=lambda k: (runs[k][2] >= 0, runs[k][1] - runs[k][0]))
        runs[i][2] = runs[j][2]
        merged = []
        for r in runs:
            if merged and merged[-1][2] == r[2]:
                merged[-1][1] = r[1]
            else:
                merged.append(r)
        runs = merged
    return runs


def main():
    paths = load_paths()
    pts, ss = [], []
    for fc in paths:
        p, s = resample(fc, STEP_M)
        pts.append(p)
        ss.append(s)
    xy = np.concatenate(pts)
    print(f"パス {len(paths)} 本, 調べる点 {len(xy)} 個")
    order = np.argsort(xy[:, 1], kind="stable")
    px, py = xy[order, 0], xy[order, 1]
    poly = np.full(len(xy), -1)
    shapes = []          # (多角形の番号, 頂点)。岸からの距離を調べる用

    with zipfile.ZipFile(N03_ZIP) as z:
        names = load_names(z)
        for i, (x0, y0, x1, y1), parts, v in iter_polygons(z):
            shapes.append((i, v))
            a, b = np.searchsorted(py, [y0, y1])
            k = a + np.flatnonzero((px[a:b] >= x0) & (px[a:b] <= x1))
            if len(k):
                poly[order[k[points_in_polygon(px[k], py[k], parts, v)]]] = i
    print(f"多角形 {len(names)} 個, どこにも入らない点 {np.mean(poly < 0) * 100:.2f} %")

    # 海や運河の上の点: 岸が近ければ最寄りの市区町村にする
    known = np.array([nm[1] != "所属未定地" for nm in names] + [False])   # 最後は番号 -1 (どこにも入らない) の分
    out_i = np.flatnonzero(~known[poly])
    poly[out_i] = -1
    cells = np.unique(np.floor(xy[out_i] * 100).astype(np.int64) @ [100000, 1])   # 0.01 度の升目
    cells = np.unique((cells[:, None] + np.array([[a * 100000 + b for a in (-1, 0, 1) for b in (-1, 0, 1)]])).ravel())
    near_xy, near_i = [], []
    for i, v in shapes:
        if not known[i]:
            continue
        m = np.isin(np.floor(v * 100).astype(np.int64) @ [100000, 1], cells)
        if m.any():
            near_xy.append(v[m])
            near_i.append(np.full(int(m.sum()), i))
    near_xy, near_i = np.concatenate(near_xy), np.concatenate(near_i)
    d, k = cKDTree(to_xy(near_xy[:, 0], near_xy[:, 1])).query(to_xy(xy[out_i, 0], xy[out_i, 1]))
    hit = d <= SHORE_M
    poly[out_i[hit]] = near_i[k[hit]]
    print(f"岸が近い点 {hit.sum()} 個を最寄りの市区町村にした。残り {(~hit).sum()} 個")

    used, index, out_paths = [], {}, []
    pos = 0
    sea = 0.0
    for s in ss:
        c = np.empty(len(s), dtype=int)
        for j, q in enumerate(poly[pos:pos + len(s)]):
            if q < 0:
                c[j] = -1
            else:
                if names[q] not in index:
                    index[names[q]] = len(used)
                    used.append(names[q])
                c[j] = index[names[q]]
        pos += len(s)
        runs = clean_runs(to_runs(s, c))
        sea += sum(b - a for a, b, n in runs if n < 0)
        out_paths.append([v for a, _, n in runs for v in (round(a), n)])

    out = {
        "attribution": "「国土数値情報（行政区域データ N03-2025）」（国土交通省）を加工して作成",
        "names": used,
        "paths": out_paths,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"出力: {OUT} ({os.path.getsize(OUT) / 1e3:.0f} kB)")
    print(f"  市区町村 {len(used)}, 区間 {sum(len(p) // 2 for p in out_paths)}, 海の区間 {sea / 1000:.1f} km")
    import stamp_data   # データが変わったら端末に取り直させる (sw.js の DATA_VERSION)
    stamp_data.stamp()


if __name__ == "__main__":
    main()
