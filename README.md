# train-meter

鉄道で移動中に、スマホ (Android の Chrome) の位置情報から次の情報を表示する Web アプリ。

- 現在の速度、過去 n 秒 (30〜1800 秒、既定 180 秒) の速度履歴グラフ
- 現在の路線名 (並走区間では候補をタップで切り替え)。運転系統 (京浜東北線・埼京線・JR神戸線 新快速 など) は種別の一つとして選ばれ、決まると系統名を大きく、正式な路線名を小さく表示する。系統が別の正式路線へ続く (京浜東北線は東北線→東海道線→根岸線) ときは、その先の停車駅も続けて表示する
- 種別 (各停・急行など) の停車駅だけを次駅に表示。種別は止まった駅・通過した駅から自動で判定し、ボタンで手動でも選べる。種別と停車駅は、種別ボタンの ✎ (または 設定 → 種別と停車駅の編集) で、縦の路線図の駅をタップして自分で設定する (ブラウザに保存。書き出し・読み込みで別の端末へ移せる)
- 進行方向の次駅と、その先の駅までの残り距離・到着予想時刻。次駅の欄をタップすると先の駅が通過駅も含めて並び、駅ごとに停車・通過をこの乗車だけ変えられる (同じはやぶさでも停車駅が違う列車など。「停止」で消える)
- トンネル情報 (トンネル内か・名前・全長 / 出口までの距離 / 次のトンネル / 次駅までのトンネル数・合計長)

GPS が途切れた (トンネル内など) ときは、直前の速度のまま線路に沿って進んだと仮定して推定し、橙色で表示する。

走行ログ (設定 → 走行ログ → 記録する) を取ると、測位ごとの生データ・判定結果・到着予想と、到着・通過などの出来事を端末内に記録し、CSV で書き出せる (予想や判定の改善用)。
画面を消して長時間記録するなら Android アプリ版の方が確実。

ブラウザ版はバックグラウンドでは位置が取れない (戻ったときに測位からやり直す)。
画面を消しても動かしたいときは Android アプリ版 (`android/`) を使う。通知に速度・次駅・到着予想が出る。

## 構成

| パス | 内容 |
|---|---|
| `docs/` | 公開する Web アプリ (GitHub Pages のルート) |
| `docs/data/rail.json` | 路線・駅・トンネルのデータ (build_data.py の出力) |
| `docs/data/types.json` | 路線ごとの種別と停車駅の初期値 (build_routes.py の出力。アプリの「種別と停車駅の編集」で端末ごとに上書きできる) |
| `docs/data/routes.json` | 運転系統 (京浜東北線・根岸線 など) ごとの停車駅の並び。正式路線をまたいで次駅を出すのに使う |
| `tools/build_routes.py` | OSM の運転系統 (route) から `types.json` と `routes.json` を作る |
| `tools/types_manual.json` | 手作りの種別と停車駅 (小田急など)。手作りがある路線は手作りを残し、OSM からはほかの路線へ乗り入れる系統だけを足す |
| `tools/route_joins.json` | 直通の対応表。OSM で別の route になっている直通運転 (京浜東北線 + 根岸線) をつなぐ |
| `tools/routes_manual.json` | 手作りの運転系統。OSM に無い系統 (湘南新宿ラインの快速・特別快速) を停車駅の並びで書く |
| `tools/fetch_raw.py` | 元データの取得 (国土数値情報 N02-24、OSM の鉄道トンネル) |
| `tools/build_data.py` | 元データを `rail.json` に加工 |
| `raw/` | 元データ (git 管理外) |
| `android/` | Android アプリ (Capacitor)。中身は `docs/` の Web アプリ |
| `android/app/src/main/java/.../TrainLocationService.java` | GPS を取り続けるフォアグラウンドサービスと通知 |
| `android/app/src/main/java/.../TrainLocationPlugin.java` | 上のサービスを JS (`app.js`) から使うためのプラグイン |

## データの作り直し

Spyder で `tools/fetch_raw.py` → `tools/build_data.py` → `tools/build_routes.py` の順に実行する。
手作りの種別 (`tools/types_manual.json`)、直通の対応表 (`tools/route_joins.json`)、手作りの系統 (`tools/routes_manual.json`) を直したときは `build_routes.py` だけでよい。
プログラム (`docs/` の JS・HTML・CSS) を変えたら `docs/sw.js` の `VERSION` (と `app.js` の `APP_VERSION`) を上げる。
データ (`docs/data/`) の版 `DATA_VERSION` は、`build_data.py`・`build_routes.py` の最後に `tools/stamp_data.py` が中身のハッシュを書き込む (データを手で直したときは `stamp_data.py` を実行)。
端末はデータが変わったときだけ取り直す (プログラムだけの更新なら数十 KB)。

## Android アプリのビルド

Node.js と Android Studio が必要。リポジトリのルートで:

```
npm install
npx cap sync android     # docs/ の中身をアプリにコピー (docs/ を変えたら毎回)
npx cap open android     # Android Studio で開く (または android/ フォルダを直接開く)
```

Android Studio で端末をつないで ▶ (Run) を押す。初回の「開始」で位置情報と通知の許可を求められる。

- 画面を消す・ほかのアプリに切り替えると、通知に「速度・路線 / 次駅・到着予想」が出て、そのまま測位を続ける
- 「停止」を押すか、最近使ったアプリの一覧からスワイプで消すと止まる
- 機種によっては省電力機能に止められる。そのときは端末の設定でこのアプリの「バッテリー」を「制限なし」にする

## 動作確認 (模擬走行)

`docs` をローカルで配信し、`?sim=路線名の一部` を付けて開くと、その路線を各駅停車で走る模擬走行になる。
トンネル内では GPS を出さないので、推定の動作も確認できる。

```
python -m http.server 8765 -d docs
http://127.0.0.1:8765/?sim=東海道新幹線&x=10
```

- `x`: 早回しの倍率、`v`: 最高速度 [km/h] (既定は新幹線 270、他 100)、`n`: 位置の誤差 [m] (既定 4。5 以上で速度の外れ値も混ぜる)、`t`: 種別 (その停車駅だけに止まる)、`r=1`: 逆向きに走る

## 出典

- 「国土数値情報（鉄道データ N02-24）」（国土交通省）を加工して作成
- © OpenStreetMap contributors（ODbL）

## ライセンス

- プログラム (`docs/` の JS・HTML・CSS、`tools/`、`android/`): MIT ライセンス (`LICENSE`)
- 路線データ (`docs/data/` の `rail.json`・`routes.json`・`types.json`): OpenStreetMap のデータ (トンネル・運転系統) を含む派生データベースなので
  [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/) で提供する (`docs/data/LICENSE.md`)。
  国土数値情報の部分は国土数値情報の利用規約に従う。

## 作成について

プログラムとデータの加工処理 (`tools/`) は、Anthropic の AI「Claude」(Claude Code) を用いて作成した。

## 免責

鉄道会社とは関係のない非公式のアプリです。表示はすべて GPS と地図データからの推定で、正確さは保証しません。
停車駅データの一部は手で作ったもので、実際と違うことがあります。停車駅や到着時刻は駅や車内の案内で確かめてください。

## プライバシー

位置情報は端末の中だけで使い、外部には送りません。走行ログも端末内 (IndexedDB) にだけ保存されます。
書き出した CSV には位置の履歴が入るので、扱いに注意してください。
