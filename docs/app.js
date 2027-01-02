/* train-meter: 鉄道移動中の速度・路線・次駅・トンネル表示
 *
 * 位置の流れ
 *   GPS (watchPosition) か模擬走行 (?sim=路線名)
 *     → onFix: 近くの線路 (パス) に当てはめ、パス上の位置 s [m] と進行方向 dir を決める
 *     → GPS が 3 秒以上来なければ tick で直前の速度のまま s を進める (推定)
 *     → render: 速度・グラフ・次駅・トンネル・路線図を描く
 *
 * Android アプリ (android/, Capacitor) の中では、GPS をネイティブのフォアグラウンドサービス
 * (TrainLocationPlugin) から受け取るので、画面を消しても動き続け、通知に次駅を出す。
 * ブラウザではバックグラウンドで位置が取れないので、戻ったときに測位からやり直す。
 */
'use strict';

const APP_VERSION = 'v48';              // 設定画面に出す版。sw.js の VERSION と同じ番号にそろえる
const R_LAT = 110574, R_LON = 111320;   // 1 度あたりの距離 [m] (build_data.py と同じ)
const CELL = 0.01;                      // 空間索引の格子 [度]
const DECEL = 0.7;                      // 列車の普通の減速度 [m/s^2] (GPS が途切れたときの停車の推定など)
const ETA_DECEL = 0.55;                 // 到着予想 (カーブを見ない簡単な式) で使う減速度 [m/s^2]。駅の手前でゆっくり入る分を含めて小さめ
// カーブを見る到着予想の減速度: 時速 40 km より上はゆるく (駅の手前で速度を落としてから入る分)、下は普通に止まる。
// 全体を 0.55 にすると止まる直前の予想が 3〜4 秒遅くなった (ログ 7 本で最も合う組)
const ETA_DECEL_HI = 0.45, ETA_DECEL_LO = 0.7, ETA_DECEL_V = 11;
const CURVE_V_K = 0.9;                  // 半径 R [m] のカーブの速度を CURVE_V_K × √R [m/s] とする (到着予想用)
const ACCEL = 0.6;                      // 到着予想で使う加速度 [m/s^2]
const TYPE_BUTTONS_MAX = 5;             // 種別がこれより多い路線はボタンではなくプルダウン
const OTHER_CANDS_MAX = 4;              // 種別の候補がこれ以下になったら、違う経路へ進む候補の次駅も添える
const SMOOTH_HALF_S = 4;              // なめらかな速度グラフの平均幅 (前後この秒数、表示はこの分遅れる)
const GPS_LOST_MS = 3000;               // これ以上 GPS が来なければ推定に切り替え
const FREEZE_MS = 10000;                // 合図がこれ以上途切れたら、アプリが裏で止められていたとみなす
const ACC_LIMIT = 150;                  // これより精度が悪い測位は捨てる [m]
const A_MAX = 1.5;                      // 速度の変化として許す加減速度 [m/s^2] (列車は通常 1 前後)
const EST_STOP_V = 60 / 3.6;            // GPS が途切れたときこれより遅ければ、次の停車駅で止まるように推定する [m/s] (通過は時速 75 km 以上)
const ISOLATED_ACC = 20;               // 推定中に単発で届いた測位で、これより精度が悪ければ速度を使わない [m]
const STOP_V = 1.5;                     // これ未満を停止とみなす [m/s]
const STOP_HOLD_MS = 3000;              // この時間停止が続いたら駅に着いたとみなす
const STOP_MARGIN = 40;                 // 駅 (ホーム) の範囲からこの距離までは駅とみなす [m] (+ GPS 精度、最大 +100)
const STOP_MARGIN_PAST = 80;            // 駅の中心を過ぎた側はこの距離まで [m] (データのホームが実際より短く、ホームの中で止まったのに 11 m 外れた)
const STOP_RADIUS = 200;                // 範囲の無い古いデータ用: 駅の中心からの距離 [m] (+ GPS 精度)
const LINE_KEEP_M = 50;                 // 今の路線がこの距離 (か GPS 精度の 2.5 倍) 以内にある間は、並走する別の路線へ乗り換えない [m]
const KEEP_STILL_M = 150;               // 止まっている間は、今の路線がこの距離以内にあれば路線を外さない [m]
const STOP_OFF_MAX = 150;               // 止まった位置の駅の中心からのずれとして使う上限 [m]
const WALK_M = 40;                      // 止まったまま、止まった所からこれ以上離れたら歩いて乗り換えたとみなす [m] (乗り換えで 45 m 歩いた例がある)
const WALK_ACC = 20;                    // 歩いたかどうかは GPS 精度がこれ以下のときだけ見る [m]
const WALK_END_V = 8;                   // これを超えたら列車で走り出した (歩いているのではない) [m/s]
const WALK_MAX_V = 3;                   // これを超えたら歩きではなく列車が動いた (止まった所を置き直す) [m/s]
const WALK_ANCHOR_ACC = 10;             // 止まった所は GPS 精度がこれ以下のときに記録する [m]
const WALK_STILL_V = 0.5;              // 止まった所は、直近 3 秒ほどの位置の動きがこれより遅いときに記録する [m/s]
const WALK_MAX_MS = 5000;              // ただし WALK_MAX_V を超えたのがこれより短ければ GPS のぶれとみなす (WALK_END_V を超えたらすぐ)
const STEP_SEC = 15;                    // 加速度で歩いたかを見る長さ [秒]
const STEP_PEAKS = 15;                  // その間に歩数のような山がこれ以上
const STEP_SM = 0.8;                    // 加速度の大きさのばらつきがこれより大きい 1 秒を、歩く揺れとみなす [m/s^2] (走行中は 0.1〜0.5)
const STEP_SHAKE = 12;                  // 歩く揺れの秒がこれ以上
const STEP_SLOW = 13;                   // GPS の速度が歩く速さ以下の秒がこれ以上 (一瞬の速度のぶれは許す)
const STEP_FIX_MS = 5000;               // GPS の速度は、これより新しい測位のものだけ使う
const STEP_LATE_MS = 10000;             // これより遅れて届いた加速度は使わない
const VIB_MOVE = 0.09;                 // GPS が無い間、加速度の大きさのばらつき (直近 VIB_MOVE_N 秒の中央値) がこれを超えたら走っている [m/s^2]
const VIB_MOVE_N = 5;
const VIB_MOVE_STEPS = 3;               // その間の歩数のような山がこれ以上なら歩いている揺れなので数えない
const VIB_STILL = 0.07;                 // 直近 VIB_STILL_N 秒の中央値がこれを下回ったら止まった [m/s^2]
const VIB_STILL_N = 8;
const VIB_FRESH_MS = 4000;              // 揺れはこれより新しく届いたものだけ使う
const VIB_RUN_MIN_MS = 20000;           // これより長く走った後に止まったときだけ、次の停車駅に着いたとみなす
const VIB_SNAP_M = 3000;                // そのとき次の停車駅までがこれより近ければ、その駅に着いたとみなす [m]
const VIB_SNAP_COAST_M = 600;           // 走っている途中で GPS が切れたときは、これより近ければ [m] (地上の路線のトンネル内の信号待ちを駅としない)
const VIB_TARGET_MIN = 200;             // 走り出したときの目標は、これより先の停車駅 [m]
const EST_RUN_ACC = 0.7;                // 揺れで走り出したときの加速度 [m/s^2]
const EST_RUN_V = 70 / 3.6;             // そのときの最高速度 [m/s]
const EST_CREEP_V = 30 / 3.6;           // 減速中に GPS が切れても、揺れているうちはこの速度までしか落とさない [m/s]
const VIB_TUNNEL_PAD = 50;              // トンネルの端からこの距離までは地下とみなす [m] (地下駅のホームの端)
const SKY_ACC = 8;                      // GPS 精度がこれ以下の測位が
const SKY_N = 5;                        // この回数続いたら、空の見える所にいるとみなす [回]
const UNDER_LEN = 500;                  // そのとき、これより長いトンネルの中を走る路線を
const UNDER_COST = 6;                   // 選びにくくする量
const EST_DWELL_MS = 30000;             // 揺れも GPS も無い地下で、駅に着いてから発車したとみなすまで
const COARSE_ST_M = 150;                // 地下で届く粗い位置が停車駅の中心からこれ以内なら、その駅に着いたとみなす [m] (実測のずれは 15〜80 m)
const COARSE_NEXT_M = 200;              // 粗い位置で着いたとみなすのは、前に粗い位置で着いた駅よりこれより先の駅だけ [m]
const BACK_V = 3;                      // これより遅いとき、GPS の速度の向きが進行方向と逆なら 0 とみなす [m/s]
const BACK_COS = -0.5;                  // 逆とみなす向きの差 (cos。-0.5 は 120 度)
const VPOS_MS = 3500;                   // GPS の速度が 0 付近のとき、移動距離から速度を求める区間の長さ [ms]
const STOPLINE_HOLD_MS = 10000;         // この時間止まった所を「最後に止まった所」とし、そこに駅のある路線を調べる
const STOPLINE_R = 250;                 // その路線の駅 (ホーム) からこの距離以内なら、駅があるとみなす [m]
const STOPLINE_REL = 200;               // いちばん近い駅がこの範囲にあれば、それよりこの距離遠いまでの駅の路線も駅があるとみなす [m]
                                        // (終点の 450 m 手前の信号待ちで、並走する別会社のホームは 240 m・乗っている路線のホームは 400 m 先だった)
const STOPLINE_COST = 3;                // 最後に止まった所に駅の無い路線を選びにくくする量
const DIR_HEADING_V = 5;                // 進行方向が決まった後は、これより速いときだけ GPS の向きで逆にする [m/s]
const FROZEN_SAME_M = 1;                // 前の測位からこれ未満しか動いていなければ、GPS が同じ位置を返しているとみなす [m]
const FROZEN_JUMP_M = 50;              // GPS が同じ位置を返し続けたあと、これ以上先へ飛んだら固まっていたとみなす [m]
const FROZEN_JUMP_V = 8;                // そのときの (飛んだ距離 / 固まっていた時間) の下限 [m/s] (大和 12。本当に止まった後の発車は 4 程度)
const FROZEN_HOLD_V = 8;                // GPS の速度がこれより速かったのに同じ位置で急に 0 になったら、直前の速度を保つ [m/s]
const FROZEN_HOLD_MS = 10000;           // 保つ長さの上限
const STATION_COVER_MAX = 150;         // 駅のホームにかかる、これより短い名前の無いトンネルは駅舎とみなして除く [m]
const STATION_BLDG_MAX = 400;          // これより短く、ほぼ駅の範囲に収まる名前の無いトンネルも駅舎とみなす [m]
// 上の決まりでは駅舎とみなされるが、実際は地下駅なのでトンネルとして残す駅 (「会社 路線名|駅名」)
const STATION_TUNNEL_KEEP = new Set([
  '東武鉄道 伊勢崎線|押上',
  '仙台市 南北線|泉中央',
  '東急電鉄 東急新横浜線|日吉',
]);
const DIR_FLIP_N = 3;                  // GPS の向きが今の進行方向と逆の測位がこの回数続いたら逆にする
const HIST_MAX_SEC = 1800;

const DEFAULTS = { logOn: false, histSec: 180, tnInside: true, tnExit: true, tnNext: true, tnSection: true };
const TN_KEYS = ['tnInside', 'tnExit', 'tnNext', 'tnSection'];

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ 設定
let settings = loadSettings();
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('tm-settings') || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings() { localStorage.setItem('tm-settings', JSON.stringify(settings)); }

// ------------------------------------------------------------ 時計 (模擬走行では早回し)
const params = new URLSearchParams(location.search);
const SIM = params.get('sim');
const SIM_X = Math.max(1, Number(params.get('x')) || 1);
const t0Perf = performance.now(), t0Wall = Date.now();
// performance.now() はスマホがスリープしている間止まることがあり、アプリを開いたままだと時計が何分も遅れた。
// 実際の走行では毎回端末の時刻を見る
const now = () => lateT || (SIM ? t0Wall + (performance.now() - t0Perf) * SIM_X : Date.now());

// Android アプリが裏にいる間、画面側 (この JS) だけ止められ、サービスが取った測位が後からまとめて届くことがある
// (20 分ぶん 1177 件が同じ 1 秒に届き、全部「今」の測位として扱っていた)。
// 遅れて届いたものは、測った時刻に時計を戻して順に処理する
const LATE_MS = 3000;                   // これより遅れて届いたら測った時刻で処理する
let lateT = 0;                          // 処理中の、遅れて届いたものの時刻 (0 = 遅れていない)
let lateSeen = 0;                       // 最後に遅れて届いたものを処理した (本当の) 時刻
function atTime(t, fn) {
  const real = Date.now();
  if (!(t > 0) || real - t <= LATE_MS || t < S.startedAt) { fn(); return; }   // 開始より前の古い測位は今までどおり
  lateT = t; lateSeen = real;
  try { fn(); } finally { lateT = 0; }
}
/** 遅れて届いたものを処理している最中か (残りがまだ届くので、今の時刻での推定や通知はしない) */
const catchingUp = () => !lateT && Date.now() - lateSeen < 1000;

// ------------------------------------------------------------ Android アプリ (Capacitor) の中か
const CAP = window.Capacitor;
const NATIVE = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform() && CAP.Plugins && CAP.Plugins.TrainLocation);
const TrainLocation = NATIVE ? CAP.Plugins.TrainLocation : null;
const BG_GAP_MS = 10000;                // ブラウザでこれ以上バックグラウンドにいたら測位からやり直す

// ------------------------------------------------------------ データ
let LINES = [], PATHS = [];
// 種別と停車駅: 路線名 → {order: [種別], short?: {種別: 略称}, types: {種別: "all" | [停車駅]}}
// data/types.json が初期値で、ブラウザで編集したもの (localStorage) がそれを路線ごとに上書きする
let BUILTIN_TYPES = {}, USER_TYPES = loadUserTypes(), TYPES = {};
function loadUserTypes() {
  try { return JSON.parse(localStorage.getItem('tm-types') || '{}') || {}; } catch { return {}; }
}
function saveUserTypes() {
  try { localStorage.setItem('tm-types', JSON.stringify(USER_TYPES)); } catch (e) { alert('保存できませんでした: ' + e.message); }
  rebuildTypes();
}
function rebuildTypes() {
  TYPES = { ...BUILTIN_TYPES, ...USER_TYPES };
  S.typeLine = null;   // 判定をやり直す
  $('typeChips').dataset.k = '';
}
const GRID = new Map();
const cellKey = (ix, iy) => ix * 100000 + iy;
// 上下線が分かれた区間のもう一方の線 { pi, lon, lat, s }。位置の当てはめだけに使い、線上の位置はパスの位置 s で持つ
// (上下線が別のトンネルで数十 m 離れている区間では、パスに無い側の線でも当てはめられるように)。
// GRID には負の値 -(番号 * 1048576 + k) - 1 で入れる
const ALTS = [];
function gridAdd(lon, lat, code) {
  for (let k = 0; k < lon.length - 1; k++) {
    const ix0 = Math.floor(Math.min(lon[k], lon[k + 1]) / CELL), ix1 = Math.floor(Math.max(lon[k], lon[k + 1]) / CELL);
    const iy0 = Math.floor(Math.min(lat[k], lat[k + 1]) / CELL), iy1 = Math.floor(Math.max(lat[k], lat[k + 1]) / CELL);
    for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) {
      const key = cellKey(ix, iy);
      let arr = GRID.get(key);
      if (!arr) GRID.set(key, arr = []);
      arr.push(code(k));
    }
  }
}
function decodeCoords(c, sc) {
  const n = c.length / 2;
  const lon = new Float64Array(n), lat = new Float64Array(n);
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) { x += c[2 * i]; y += c[2 * i + 1]; lon[i] = x / sc; lat[i] = y / sc; }
  return { lon, lat };
}

async function loadData() {
  const res = await fetch('data/rail.json');
  if (!res.ok) throw new Error('rail.json を読めませんでした: ' + res.status);
  const js = await res.json();
  LINES = js.lines;
  $('attrib').textContent = '出典: ' + js.attribution;
  try {   // 種別と停車駅 (無くても動く)
    const tr = await fetch('data/types.json');
    if (tr.ok) BUILTIN_TYPES = await tr.json();
  } catch (e) { console.warn('types.json', e); }
  try {   // 運転系統の停車駅の並び (正式路線をまたいで次駅を出すため。無くても動く)
    const rr = await fetch('data/routes.json');
    if (rr.ok) ROUTES = await rr.json();
  } catch (e) { console.warn('routes.json', e); }
  try {   // 沿線の市区町村 (無くても動く)。パスの順番で引くので、本数が合わないものは使わない
    const cr = await fetch('data/cities.json');
    const cj = cr.ok ? await cr.json() : null;
    if (cj && cj.paths.length === js.paths.length) {
      CITIES = cj;
      $('attrib').textContent += ' / ' + cj.attribution;
    }
  } catch (e) { console.warn('cities.json', e); }
  rebuildTypes();
  const sc = js.scale;
  PATHS = js.paths.map((p, pi) => {
    const { lon, lat } = decodeCoords(p.c, sc);
    const n = lon.length, cd = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const cl = Math.cos((lat[i] + lat[i - 1]) / 2 * Math.PI / 180);
      cd[i] = cd[i - 1] + Math.hypot((lon[i] - lon[i - 1]) * R_LON * cl, (lat[i] - lat[i - 1]) * R_LAT);
    }
    gridAdd(lon, lat, (k) => pi * 1048576 + k);
    for (const [c, s] of p.a || []) {
      const ai = ALTS.length;
      ALTS.push({ pi, ...decodeCoords(c, sc), s });
      gridAdd(ALTS[ai].lon, ALTS[ai].lat, (k) => -(ai * 1048576 + k) - 1);
    }
    const st = p.s.map(([nm, s, a, b]) => ({ n: nm, s, a: a ?? s, b: b ?? s }));   // a〜b: 駅 (ホーム) の範囲
    // 駅のホームにかかる短い名前の無いトンネルは、線路の上の駅舎・駅ビル (八王子みなみ野・池袋の東武線など。
    // OSM で tunnel=yes + covered=yes になっている) なので、トンネルとして扱わない
    // 150 m 以上でも、8 割以上が駅の範囲 (ホーム ± 50 m) に収まり、前後 100 m に別のトンネルが無い (地下駅ではない)
    // ものは駅舎・駅ビル (藤沢・大船・川崎・大宮・高崎・新宿など)
    const tn0 = p.t.map(([a, b, nm]) => ({ a, b, n: nm || null }));
    const tn = tn0.filter((t) => {
      if (t.n) return true;
      const over = st.filter((x) => t.b >= x.a - 50 && t.a <= x.b + 50);
      if (!over.length) return true;
      if (over.some((x) => STATION_TUNNEL_KEEP.has(`${LINES[p.l].c} ${LINES[p.l].n}|${x.n}`))) return true;
      const len = t.b - t.a;
      if (len < STATION_COVER_MAX) return false;
      const inside = Math.max(...over.map((x) => Math.min(t.b, x.b + 50) - Math.max(t.a, x.a - 50)));
      const near = tn0.some((u) => u !== t && u.b >= t.a - 100 && u.a <= t.b + 100);
      return !(len <= STATION_BLDG_MAX && inside >= 0.8 * len && !near);
    });
    return { line: p.l, lon, lat, cd, len: cd[n - 1], loop: !!p.o, st, tn };
  });
  // 「路線|駅名」→ 駅の位置 (同じ路線で複数のパスにあるときは最初のもの)
  PATHS.forEach((P, pi) => {
    for (const st of P.st) {
      const key = `${lineLabel(P.line)}|${st.n}`;
      if (!STATION_POS.has(key)) STATION_POS.set(key, { pi, s: st.s, ...pointAt(P, st.s) });
    }
  });
}

const lineLabel = (li) => `${LINES[li].c} ${LINES[li].n}`;   // データ (種別・系統・保存した設定) のキー

// 表示用の路線名。国土数値情報は JR の本線を「東海道線」「東北線」のように「本」を付けずに書くので、
// 正式名が「○○本線」のものは本線にして表示する (キーは国土数値情報の名前のまま)
const HONSEN = new Set(['函館', '室蘭', '根室', '宗谷', '石北', '釧網', '留萌', '日高', '東北', '奥羽', '羽越', '総武',
  '中央', '信越', '北陸', '東海道', '関西', '紀勢', '山陽', '山陰', '鹿児島', '日豊', '長崎', '筑豊', '久大', '豊肥']);
function showLabel(label) {
  const m = /^(JR\S+) (.+)線$/.exec(label);
  return m && HONSEN.has(m[2]) ? `${m[1]} ${m[2]}本線` : label;
}
const lineShow = (li) => showLabel(lineLabel(li));

// 運転系統: 種別名 → 停車駅の並び [[路線, 駅名], ...] (data/routes.json、OSM から作成)
let ROUTES = {};
let CITIES = null;   // 沿線の市区町村 {names, paths} (cities.json)
const STATION_POS = new Map();

/** 今の種別が運転系統ならその名前 (京浜東北線・根岸線 など)、そうでなければ null。
 *  系統が今の路線を通るときだけ (手で作った東海道線の「普通」が、東北線の系統「普通」と名前だけ一致していた) */
function currentRoute() {
  const T = lineTypes();
  const ty = currentType(T);
  if (!ty || !ROUTES[ty] || !PATHS[S.pi]) return null;
  return routeLines(ty).has(PATHS[S.pi].line) ? ty : null;
}

/** 運転系統が通る正式路線 (line index の集合)。路線の当てはめで乗り換えを選びやすくするため */
function routeLines(name) {
  const r = ROUTES[name];
  if (!r) return null;
  if (!r._lines) r._lines = new Set(r.map(([lab]) => LINES.findIndex((l) => `${l.c} ${l.n}` === lab)));
  return r._lines;
}

/** 路線名の表示: 運転系統が決まっていれば愛称 (系統名) を大きく、正式名 (会社名なし) を小さく
 *  (京浜東北線なら 大きく 京浜東北線、小さく 東海道本線)。決まっていなければ正式名 (会社名つき) を大きく */
function lineDisplay(P) {
  if (!P) return { main: !S.running ? '路線未判定' : !S.lastFixAt ? '測位待ち…' : '線路の近くにいません', sub: '' };
  const r = currentRoute();
  return r ? { main: routeNick(r), sub: lineShow(P.line).replace(/^\S+ /, '') } : { main: lineShow(P.line), sub: '' };
}

/** 直通でつないだ系統名 (京浜東北線・根岸線) は最初の系統名だけにする。
 *  「・」で分けたどれもが「線」で終わり、2 つ目以降が路線名のときだけ (横須賀・総武快速線 はそのまま) */
function routeNick(r) {
  const parts = r.split('・');
  if (parts.length > 1 && parts.every((p) => p.endsWith('線')) &&
      parts.slice(1).some((p) => LINES.some((l) => l.n === p))) return parts[0];
  return r;
}

/** 点の近くにあるパスを探し、パスごとに最も近い投影を返す */
function candidates(lat, lon, radius) {
  const cl = Math.cos(lat * Math.PI / 180);
  const cx = Math.floor(lon / CELL), cy = Math.floor(lat / CELL);
  const best = new Map();
  for (let ix = cx - 1; ix <= cx + 1; ix++) for (let iy = cy - 1; iy <= cy + 1; iy++) {
    const arr = GRID.get(cellKey(ix, iy));
    if (!arr) continue;
    for (const code of arr) {
      // 負の値は上下線が分かれた区間のもう一方の線 (ALTS)。線上の位置はパスの位置に割り振ったものを使う
      const alt = code < 0 ? ALTS[Math.floor((-code - 1) / 1048576)] : null;
      const k = code < 0 ? (-code - 1) % 1048576 : code % 1048576;
      const pi = alt ? alt.pi : Math.floor(code / 1048576);
      const P = PATHS[pi], G = alt || P, sv = alt ? alt.s : P.cd;
      const ax = (G.lon[k] - lon) * R_LON * cl, ay = (G.lat[k] - lat) * R_LAT;
      const bx = (G.lon[k + 1] - lon) * R_LON * cl, by = (G.lat[k + 1] - lat) * R_LAT;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      let t = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d > radius) continue;
      const cur = best.get(pi);
      if (!cur || d < cur.d) {
        best.set(pi, {
          pi, line: P.line, d,
          s: sv[k] + t * (sv[k + 1] - sv[k]),
          // もう一方の線をパスと逆向きに描いていても、パスの向きにそろえる (進行方向の判定に使う)
          bearing: (Math.atan2(dx, dy) * 180 / Math.PI + (alt && sv[k + 1] < sv[k] ? 180 : 0) + 360) % 360,
        });
      }
    }
  }
  return [...best.values()];
}

/** パス上の距離 s の経緯度 (模擬走行用) */
function pointAt(P, s) {
  const cd = P.cd;
  let lo = 0, hi = cd.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cd[m] <= s) lo = m; else hi = m; }
  const f = cd[hi] > cd[lo] ? (s - cd[lo]) / (cd[hi] - cd[lo]) : 0;
  return { lat: P.lat[lo] + f * (P.lat[hi] - P.lat[lo]), lon: P.lon[lo] + f * (P.lon[hi] - P.lon[lo]) };
}

// ------------------------------------------------------------ 状態
const S = {
  running: false, startedAt: 0,
  stopOv: new Map(),           // この乗車だけの停車 (true) / 通過 (false) の手の指定。駅名 → 真偽。「停止」で消す
  pi: -1, s: 0, dir: 0,       // パス, パス上の位置 [m], 進行方向 (+1 / -1 / 0=未定)
  speed: 0,                    // [m/s] (外れ値除去・加減速制限後)
  sVar: 0,                     // s の推定分散 [m^2]
  anchorS: 0,                  // 進行方向を移動量から決めるときの基準位置
  lastRawAt: 0,                // 最後に測位が届いた時刻 (捨てたものも含む)
  noClampUntil: 0,             // GPS 復帰直後、この時刻までは加減速の制限をかけない
  fixes: [],                   // 直近 6 秒の測位 (速度の食い違い確認用)
  vRaw: [],                    // 直近の生の速度 (中央値フィルタ用)
  estDecel: 0,                 // 推定中に続ける減速度 [m/s^2]
  slowSince: 0,                // 停止し始めた時刻
  stopSt: null,                // 停車中の駅 {pi, s, n}
  stopOffs: [],                // この乗車で止まった位置の、駅の中心からのずれ [m] (進行方向が正。乗っている車両の位置で決まる)
  stopLines: null,             // 最後に止まった所に駅のある路線 (line index の Set)。駅の無い所で止まったら空
  stopLinesAt: 0,              // stopLines を調べた停止 (slowSince)
  dirFlipN: 0,                 // GPS の向きが進行方向と逆だった測位が続いた回数
  frozenAt: 0,                 // GPS が同じ位置を返し始めた時刻 (0 = 返していない)
  frozenV: 0,                  // そのときの直前の生の速度 [m/s]
  arrivedAt: 0,                // 最後に駅に着いたと判定した時刻
  arrivedOff: false,           // そのとき止まった位置のずれを stopOffs に足したか
  walkAnchor: null, fastSince: 0,           // 止まった所 {lat, lon} (歩いて乗り換えたかを見るため)
  steps: [],                   // 加速度の直近 STEP_SEC 秒 [{t, pk, sm, slow}]
  vib: [], vibMove: false,     // 揺れの直近 VIB_STILL_N 秒 [{t, sm, pk}] と、揺れから見て走っているか
  vibRun: null,                // GPS が無い間に揺れで走り出した走行 {t0, target: 止まる位置 s}
  tunRun: null,                // 揺れも GPS も無い地下での、駅ごとに止まるとみた走行 {target: 止まる位置 s, hold: 発車とみなす時刻, go: 駅から走り出したか}
  coarse: null,                // 最後に粗い位置で着いたとみなした駅 {pi, s, n}
  coarsePos: null,             // 最後に届いた粗い位置 {lat, lon} (同じ位置が 1〜2 分くり返し届く)
  lostS: 0, lostV: 0,          // GPS が切れたときのパス上の位置 [m] と速度 [m/s]
  skyN: 0,                     // GPS 精度が SKY_ACC 以下の測位が続いた回数
  walking: false,              // 歩いて乗り換えた後、列車で走り出すまで
  walkReleased: null,          // 歩き出したときに解除したもの (表示用)
  typeLine: null,              // 種別を判定している路線 (line index)
  typeSel: null,               // 手動で選んだ種別 (null = 自動)
  typeCands: null,             // 自動判定: まだ可能性のある種別の配列
  passCheck: null,             // 駅を通過したか調べるための直前の位置 {pi, s}
  passOutside: false,          // 直前の位置が駅の範囲の外だったか (範囲に外から入るのを見たときだけ通過を判定する)
  afterGap: false,             // バックグラウンドから戻った直後 (次の測位で位置を取り直す)
  hiddenAt: 0,
  background: false,           // Android アプリが裏にいるか (裏でも止められないよう WebView には見えていると伝えているので、document.hidden では分からない)
  acc: null,
  est: false,                  // 推定中か
  lastFixAt: 0, lastFix: null, lastTick: 0, lastMatchAt: 0,
  alts: [],                    // 区別できない路線の候補 (line index)
  pinnedLine: null, pinnedSeen: 0,
  routeNow: null,              // 決まっている運転系統 (路線をまたいで引き継ぐ)
  hist: [],                    // [{t, v, est}]
};

function angDiff(a, b) { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }

function onFix(fix) {
  const t = now();
  // 速度・向きが分からないとき、端末によっては null ではなく負の値 (iPhone の位置情報の -1 など) や NaN が来るので、
  // 「分からない」(null) にそろえる
  const known = (x) => x != null && Number.isFinite(x) && x >= 0;
  if (!known(fix.speed) || !known(fix.heading)) fix = { ...fix, speed: known(fix.speed) ? fix.speed : null, heading: known(fix.heading) ? fix.heading : null };
  const { lat, lon, accuracy } = fix;
  S.acc = accuracy;
  S.lastSeenAt = t;   // 捨てる測位も含めて、位置が届いた時刻
  if (accuracy > ACC_LIMIT) { logFix(t, fix, 'rejected'); return; }   // 精度が悪い (トンネル内の基地局測位など)

  // 速度: GPS の値を優先、無ければ前回位置との差
  let v = fix.speed;
  if ((v == null || Number.isNaN(v)) && S.lastFix) {
    const dt = (t - S.lastFix.t) / 1000;
    if (dt > 0.5) {
      const cl = Math.cos(lat * Math.PI / 180);
      v = Math.hypot((lon - S.lastFix.lon) * R_LON * cl, (lat - S.lastFix.lat) * R_LAT) / dt;
    }
  }
  if (v == null || Number.isNaN(v)) v = S.speed;
  // 遅いときに GPS の速度の向きが進行方向と逆なら、止まっているときのノイズ (停車後に逆向きの時速 5〜8 km が 6 秒続き、
  // 着いた判定が遅れた)。歩いているときは向きを問わない。折り返しで逆へ走り出すときは BACK_V を超えてから効く
  if (v != null && v < BACK_V && fix.heading != null && S.pi >= 0 && S.dir !== 0 && !S.walking) {
    const tg = tangent(PATHS[S.pi], S.s), h = fix.heading * Math.PI / 180;
    if ((Math.sin(h) * tg.x + Math.cos(h) * tg.y) * S.dir < BACK_COS) v = 0;
  }
  // GPS が走行中に 0 付近を返すことがあるので、直近 3 秒ほどの移動距離と食い違えば移動距離の方を使う。
  // 長い区間で見ると、止まる直前に減速前の速い区間の平均で上書きしてしまう (時速 3 km が 27 km になった)。
  // GPS の速度がほぼ 0 のときだけ使う (位置が飛んだときに、測った速度を速すぎる値で上書きしないように)
  S.fixes.push({ t, lat, lon, acc: accuracy });
  while (S.fixes.length && S.fixes[0].t < t - VPOS_MS) S.fixes.shift();
  const f0 = S.fixes[0];
  S.vPosWin = null;
  if (f0 && t - f0.t >= 2500) {
    const cl = Math.cos(lat * Math.PI / 180);
    const dist = Math.hypot((lon - f0.lon) * R_LON * cl, (lat - f0.lat) * R_LAT);
    const vPos = dist / ((t - f0.t) / 1000);
    S.vPosWin = vPos;
    if (dist > 2 * (accuracy + f0.acc) && vPos > 4 && v < STOP_V) v = vPos;
  }
  // GPS が同じ位置・速度 0 を返し続けたあと急に先へ飛んだら、止まっていたのではなく GPS が固まっていた
  // (小田急の大和の手前で 13 秒、精度 4 m のまま。飛んだ先は 159 m 先で時速 29 km)。
  // 固まっている間は本当の停車と見分けられないので、飛んだ時点で、着いた判定を取り消し、速度を測った値に戻す
  const moved = S.lastFix ? Math.hypot((lon - S.lastFix.lon) * R_LON * Math.cos(lat * Math.PI / 180), (lat - S.lastFix.lat) * R_LAT) : Infinity;
  if (moved < FROZEN_SAME_M) {
    if (!S.frozenAt) { S.frozenAt = S.lastFix.t; S.frozenV = S.vRaw.length ? S.vRaw[S.vRaw.length - 1] : 0; }
    // 速く走っていたのに、同じ位置のまま急に 0 になった (時速 70 km から数秒で 0 など、ありえない変化) なら、しばらく直前の速度を保つ。
    // 止まるときは GPS の速度が少しずつ下がってから 0 になるので、これには当たらない
    // (移動距離からの速度は、止まった位置のせいで下がっていくので使わない)
    if (!(fix.speed >= 0.3) && S.frozenV > FROZEN_HOLD_V && t - S.frozenAt < FROZEN_HOLD_MS) v = Math.max(v, S.speed);
  } else if (S.frozenAt) {
    const dur = (t - S.frozenAt) / 1000, jump = moved;
    if (dur >= 3 && jump > Math.max(FROZEN_JUMP_M, 3 * accuracy) && jump / dur > FROZEN_JUMP_V) {
      const sp = fix.speed;
      v = sp != null && !Number.isNaN(sp) && sp > STOP_V ? sp : jump / dur;
      // 固まっていた間の位置は移動距離からの速度にも使わない (残すと飛んだ距離で時速 120 km になった)
      S.vRaw = []; S.fixes = [S.fixes[S.fixes.length - 1]]; S.noClampUntil = t + 3000; S.slowSince = 0;
      S.walkAnchor = null;   // 固まっていた位置は止まった所ではない (飛んだ先までを歩いたと取り違えた)
      if (S.stopSt && S.arrivedAt >= S.frozenAt) {
        logEvent('arrive', S.stopSt.n, '取り消し (GPS が固まっていた)');
        if (S.arrivedOff) S.stopOffs.pop();
        S.stopSt = null;
      }
      logEvent('gps', '', `GPS が ${Math.round(dur)} 秒固まっていた (${Math.round(jump)} m 先へ)`);
    }
    S.frozenAt = 0;
  }
  const dtPrev = S.lastFixAt ? (t - S.lastFixAt) / 1000 : 0;
  // GPS が途切れている間にぽつんと届く精度の悪い測位 (屋根のある駅など) は速度が当てにならない。
  // 位置だけ使い、推定は続ける。続けて届いたか精度が良ければ復帰とみなす
  const isolated = S.est && accuracy > ISOLATED_ACC && t - S.lastRawAt > 2500;
  S.lastRawAt = t;
  if (isolated) v = S.speed;
  else if (S.est) { S.vRaw = []; S.noClampUntil = t + 3000; }   // 復帰: 推定値からなだらかにせず測った速度をそのまま使う
  if (!isolated) v = filterSpeed(v, dtPrev, t);
  // 予測位置 (推定中は tick が既に進めている)
  const pred = S.est ? S.s : S.s + S.dir * S.speed * dtPrev;

  // GPS の精度が良い状態が続いていれば地上にいる。地下を走る路線は選びにくくする (横浜の JR のホームで、
  // すぐ下の地下を通る東横線になり、発車後も 30 秒ほどそのままだった)
  S.skyN = accuracy <= SKY_ACC && fix.speed != null ? S.skyN + 1 : 0;
  const under = (c) => S.skyN >= SKY_N && c.line !== S.pinnedLine &&
    PATHS[c.pi].tn.some((tn) => tn.b - tn.a >= UNDER_LEN && c.s >= tn.a && c.s <= tn.b);
  const radius = Math.min(250, Math.max(40, accuracy * 2));
  const cands = candidates(lat, lon, radius);
  let chosen = null;
  if (cands.length) {
    const sig = Math.max(accuracy, 10);
    for (const c of cands) {
      let cost = (c.d / sig) ** 2;
      if (S.pi >= 0) {
        if (c.pi === S.pi) cost += (Math.abs(c.s - pred) / 200) ** 2;
        else {
          // 運転系統が決まっていれば、その系統が通る路線への乗り換えは同じ路線並みに扱う (東京で東北線→東海道線など)
          const rl = S.routeNow ? routeLines(S.routeNow) : null;
          cost += c.line === PATHS[S.pi].line || (rl && rl.has(c.line)) ? 1 : 2.5;
        }
      }
      if (v > 3 && fix.heading != null && !Number.isNaN(fix.heading)) {
        const ad = Math.min(angDiff(fix.heading, c.bearing), angDiff(fix.heading, c.bearing + 180));
        cost += (ad / 25) ** 2;
      }
      if (PATHS[c.pi].len < 2000) cost += 1.5;   // 駅構内の引込線などの短いパスは選びにくく
      if (lacksStopStation(c.line)) cost += STOPLINE_COST;
      if (under(c)) cost += UNDER_COST;
      if (S.pinnedLine != null && c.line === S.pinnedLine) cost -= 4;
      c.cost = cost;
    }
    cands.sort((a, b) => a.cost - b.cost);
    chosen = cands[0];
    // 並走する別の路線へは、今の路線が近くに無くなるまで乗り換えない。線路の中心線どうしは 10〜30 m しか
    // 離れていないことが多く、GPS の誤差で近い方が入れ替わる (大きな駅の付近で並走する別会社の線や新幹線など)。
    // 停車中は乗り換えない。手で選んだ路線と、運転系統が通る路線へは今までどおり。
    // 最後に止まった所に今の路線の駅が無く、乗り換え先の路線にはあるときも乗り換える (並走する新幹線などに取り違えたままにならないように)
    // 歩いて乗り換えた後 (列車で走り出すまで) は、今の路線に留めない (藤沢で JR から小田急のホームへ移っても、
    // 線路が 15〜20 m しか離れていないので JR のままになり、発車後も 40 秒ほど次駅が辻堂だった)
    // ただし列車の速さで動き出した測位からは今の路線に留める (歩いて JR に乗り換えて発車した最初の測位で、
    // 並走する小田急の線路が近く、そちらへ移って次駅や種別が狂った。歩行の解除はこの後の updateStop)
    const walkingNow = S.walking && Math.max(v, fix.speed || 0) < WALK_END_V;   // 速度はならす前の GPS の値でも見る (ならした値は最初の測位で時速 10 km だった)
    if (S.pi >= 0 && !walkingNow && chosen.line !== PATHS[S.pi].line && chosen.line !== S.pinnedLine &&
        !(lacksStopStation(PATHS[S.pi].line) && !lacksStopStation(chosen.line))) {
      const rl = S.routeNow ? routeLines(S.routeNow) : null;
      if (!(rl && rl.has(chosen.line))) {
        const cur = PATHS[S.pi].line;
        const keepD = Math.max(LINE_KEEP_M, accuracy * 2.5, v < STOP_V ? radius : 0);
        // 今の路線は探す範囲 (radius) の外にあることもあるので、keepD まで広げて探す
        const stay = cands.find((c) => c.line === cur && c.d <= keepD) ||
          candidates(lat, lon, keepD).filter((c) => c.line === cur).sort((a, b) => a.d - b.d)[0];
        if (stay && !(under(stay) && !under(chosen))) { stay.cost = stay.cost ?? chosen.cost; chosen = stay; }
      }
    }

    // 区別できない路線 (候補が近く、評価も僅差) を手動選択用に並べる
    const alts = [];
    for (const c of cands) {
      if (c.d > Math.max(accuracy, 30) + 25) continue;
      if (S.pinnedLine == null && c.cost > chosen.cost + 3) continue;
      if (!alts.includes(c.line)) alts.push(c.line);
    }
    S.alts = alts.length > 1 ? alts : [];
    if (S.pinnedLine != null) {
      if (cands.some((c) => c.line === S.pinnedLine)) S.pinnedSeen = t;
      else if (t - S.pinnedSeen > 30000) S.pinnedLine = null;
    }
  }

  if (chosen) {
    const P = PATHS[chosen.pi];
    let s, dir = S.dir;
    const coarse = isolated && chosen.pi === S.pi ? coarseFix(fix, chosen.s, t) : null;
    if (coarse) {
      s = coarse.s; v = coarse.v;
      S.anchorS = s;   // 推定が行き過ぎていて駅まで戻したとき、逆向きに動いたと取り違えないように
    } else if (S.afterGap) {
      // バックグラウンドから戻った: 位置は測位をそのまま使い、進行方向は同じパスなら引き継ぐ
      s = chosen.s; S.sVar = Math.max(accuracy, 5) ** 2; S.anchorS = s;
      if (chosen.pi !== S.pi) dir = 0;
    } else if (chosen.pi === S.pi && isolated && S.dir !== 0 && vibUsable(t)) {
      // 地下で揺れから推定している間は、ぽつんと届く精度の悪い測位で位置を動かさない (地下鉄で 1 駅分ほど前後に飛び、
      // 着いた駅が行ったり来たりした)
      s = S.s;
    } else if (chosen.pi === S.pi) {
      // パス上の位置を予測と測位の加重平均で滑らかにする (1 次元カルマンフィルタ)
      const pv = S.sVar + (3 * dtPrev) ** 2 + 4;
      const rv = Math.max(accuracy, 5) ** 2;
      const innov = ringDiff(P, chosen.s, pred);
      if (Math.abs(innov) > 300) { s = chosen.s; S.sVar = rv; }
      else {
        const k = pv / (pv + rv);
        s = wrapS(P, pred + k * innov);
        S.sVar = (1 - k) * pv;
      }
    } else {
      s = chosen.s; S.sVar = Math.max(accuracy, 5) ** 2;
      dir = 0; S.anchorS = s; S.stopSt = null;
      // つながる別のパスへ移ったなら、入った端から進行方向が分かる
      if (S.pi >= 0 && S.dir !== 0) {
        const lk = pathLink(S.pi, S.dir > 0 ? 1 : 0);
        if (lk && lk.qi === chosen.pi) dir = lk.entry === 0 ? 1 : -1;
      }
    }
    // 進行方向: 走行中なら GPS の向き、向きが無ければ一定距離動いた向き。停止中は変えない。
    // 動き出しや止まる直前の GPS の向きは当てにならない (品川の発車で 185° のところ 21° だった) ので、
    // 方向が決まった後は速くなるまで向きでは逆にしない。速くても高架下などで向きだけ外れることがある
    // (浜松町で 220° のところ 332°・4°) ので、逆向きが DIR_FLIP_N 回続いたときだけ逆にする
    // 推定中にぽつんと届く測位 (地下鉄で 20 秒おき・精度 100 m) は、止まっていても向きを決める手がかりにする
    // (地下鉄の路線へ移ったときに向きが分からなくなり、速度 0 のまま次駅が出なかった)
    if (v <= 1 && !isolated) { S.anchorS = s; S.dirFlipN = 0; }
    else if (v > (dir === 0 ? 2 : DIR_HEADING_V) && fix.heading != null && !Number.isNaN(fix.heading)) {
      const hd = Math.cos((fix.heading - chosen.bearing) * Math.PI / 180) >= 0 ? 1 : -1;
      if (dir === 0 || hd === dir) S.dirFlipN = 0;
      else if (++S.dirFlipN >= DIR_FLIP_N) S.dirFlipN = 0;
      if (S.dirFlipN === 0) dir = hd;
      S.anchorS = s;
    } else {
      S.dirFlipN = 0;
      // 逆にするのは、GPS 精度の 2 倍より大きく動いたときだけ (川崎のホームで精度 100 m の位置が 41 m ずれて逆になった)
      const ds = ringDiff(P, s, S.anchorS);
      if (Math.abs(ds) > (dir === 0 || Math.sign(ds) === dir ? 25 : Math.max(25, 2 * accuracy))) { dir = Math.sign(ds); S.anchorS = s; }
    }
    S.pi = chosen.pi; S.s = s; S.dir = dir;
    S.lastMatchAt = t;
    checkPassing(P, v);
    S.afterGap = false;
  } else if (S.lastMatchAt && t - S.lastMatchAt > 30000 &&
             // 止まっている間は、今の路線が KEEP_STILL_M 以内にあれば外さない (乗り換え駅で 7 分待つ間、
             // 精度 10 m のまま線路から 60 m 離れた位置が続き、路線が消えていた)
             !(v < STOP_V && S.pi >= 0 && candidates(lat, lon, KEEP_STILL_M).some((c) => c.pi === S.pi))) {
    S.pi = -1; S.dir = 0; S.alts = [];   // 線路から離れた
  }
  S.speed = v;
  if (isolated) { updateStop(t); logFix(t, fix, 'isolated'); return; }
  S.est = false; S.tunRun = null; S.coarse = null; S.coarsePos = null; S.vibRun = null;   // GPS が戻ったら揺れによる推定はやめる
  S.lastFixAt = t;
  S.lastFix = { t, lat, lon };
  pushHist(t, v, false);
  updateStop(t);
  logFix(t, fix, '');
  S.routeNow = currentRoute();   // 画面を消している間 (render が動かない) も系統を覚えておく
  if (NATIVE) updateNotification(t);
}

/** ブラウザでバックグラウンドから戻ったとき: 離れていた間の推定は当てにならないので測位からやり直す */
function resetAfterGap() {
  S.lastFixAt = 0; S.lastFix = null; S.est = false;
  S.vRaw = []; S.fixes = []; S.stopSt = null; S.slowSince = 0; S.passCheck = null; S.passOutside = false; S.frozenAt = 0;
  S.tunRun = null; S.coarse = null; S.coarsePos = null; S.skyN = 0;
  S.afterGap = true;
  logEvent('gap', '', 'バックグラウンドから復帰');
}

/** 生の速度から外れ値を除く: 直近 3 点の中央値 → 前回からの変化を加減速度の上限で制限 */
function filterSpeed(raw, dt, t) {
  raw = Math.max(0, raw);
  S.vRaw.push(raw);
  if (S.vRaw.length > 3) S.vRaw.shift();
  if (dt > 10) S.vRaw = [raw];               // 長く途切れた後は過去を使わない
  const med = [...S.vRaw].sort((a, b) => a - b)[Math.floor(S.vRaw.length / 2)];
  // 推定中・復帰直後は直前の速度が当てにならないので、加減速の制限をかけない
  if (S.est || !S.lastFixAt || dt > 10 || t < S.noClampUntil) return med < 0.3 ? 0 : med;
  const lim = A_MAX * dt + 0.5;
  const v = Math.max(S.speed - lim, Math.min(S.speed + lim, med));
  return v < 0.3 ? 0 : v;
}

/** パス上の 2 点の差 a - b (環状線は近い向きで) */
function ringDiff(P, a, b) {
  let d = a - b;
  if (P.loop) { d = ((d % P.len) + P.len) % P.len; if (d > P.len / 2) d -= P.len; }
  return d;
}
function wrapS(P, s) {
  return P.loop ? ((s % P.len) + P.len) % P.len : Math.max(0, Math.min(P.len, s));
}

/** 歩いて乗り換えた: 乗る列車が変わるので、止まる位置のずれ・手で選んだ路線と種別・この乗車だけの停車駅の指定を解除する */
function startWalk(note) {
  S.walking = true;
  const had = [S.stopOffs.length && '止まる位置の補正', S.pinnedLine != null && '路線', S.typeSel && '種別', S.stopOv.size && '停車駅の指定']
    .filter(Boolean);
  logEvent('walk', '', note + (had.length ? ` (${had.join('・')}を解除)` : ''));
  S.stopOffs = [];
  S.pinnedLine = null;
  S.typeSel = null; S.typeLine = null;   // 種別は判定からやり直す
  S.stopOv.clear();
  S.walkReleased = had;
}

/** 加速度の 1 秒分の要約 (Android アプリのみ)。歩く揺れが続き、GPS の速度も歩く速さ以下なら歩いている。
 *  走行中や停車中にスマホを持ち直すなどの揺れは 10 秒足らずで終わるので、STEP_SEC 秒を通して見る */
function onMotion(m) {
  logMotion(m);
  if (!S.running || !m || !m.n) return;
  const t = now();
  // 画面が消えている間にまとめて届いた古い分は、そのときの速度が分からないので使わない
  if (t - m.t > STEP_LATE_MS) { S.steps = []; S.vib = []; return; }
  updateVib(t, m);
  // GPS が無い (地下) ときは、推定で止まっていれば歩いているかを見る (地下鉄を降りて歩いたのに気づかなかった)
  const slow = S.est ? S.speed < STOP_V && !S.vibRun : S.lastFix && t - S.lastFix.t < STEP_FIX_MS && S.speed < WALK_MAX_V;
  S.steps.push({ t: m.t, pk: m.pk, sm: m.sm, slow });
  while (S.steps.length && S.steps[0].t < m.t - STEP_SEC * 1000) S.steps.shift();
  const w = S.steps;
  if (S.walking || !slow || w.length < STEP_SEC) return;
  let pk = 0, shake = 0, nSlow = 0;
  for (const x of w) { pk += x.pk; if (x.sm > STEP_SM) shake++; if (x.slow) nSlow++; }
  if (pk >= STEP_PEAKS && shake >= STEP_SHAKE && nSlow >= STEP_SLOW) startWalk('歩いて移動した (加速度)');
}

/** 揺れから列車が走っているか (S.vibMove) を決める。地下では停車中 0.03〜0.06、走行中 0.1〜0.3 m/s^2 だった。
 *  歩いている揺れ (歩数のような山がある) は走行に数えない */
function updateVib(t, m) {
  S.vib.push({ t, sm: m.sm, pk: m.pk });
  while (S.vib.length > VIB_STILL_N) S.vib.shift();
  const med = (a) => { const s = a.map((x) => x.sm).sort((p, q) => p - q); return s[s.length >> 1]; };
  const recent = S.vib.slice(-VIB_MOVE_N);
  const steps = recent.reduce((a, x) => a + x.pk, 0);
  if (!S.vibMove && recent.length === VIB_MOVE_N && med(recent) > VIB_MOVE && steps < VIB_MOVE_STEPS) S.vibMove = true;
  else if (S.vibMove && S.vib.length === VIB_STILL_N && med(S.vib) < VIB_STILL) S.vibMove = false;
}

/** 揺れで走行を推定してよいか: 揺れが届いていて、トンネル (地下) の中にいるとき。
 *  地上の駅で GPS が切れたまま待つ間は、人の動きやスマホを持ち直す揺れを走り出しと取り違え、隣の駅に着いたことになった
 *  (停車中の 15〜35% の時間が走行の揺れと同じ大きさだった) */
function vibUsable(t) {
  if (!S.vib.length || t - S.vib[S.vib.length - 1].t > VIB_FRESH_MS || S.pi < 0) return false;
  return PATHS[S.pi].tn.some((tn) => S.s >= tn.a - VIB_TUNNEL_PAD && S.s <= tn.b + VIB_TUNNEL_PAD);
}

/** GPS が無い間、揺れで走り出し・停車を推定する (地下鉄で 20 分ほど GPS が無く、推定の速度が 0 のままだった)。
 *  走り出したら次の停車駅へ向けて加速し、その駅で止まるように減速する。揺れが止んだら、
 *  次の停車駅の近くならその駅に着いたとみなす */
function estByVib(t, dt) {
  // 歩いて降りた後は、駅の中の揺れ (エスカレーターなど) を走行と取り違えるので、GPS が戻るまで使わない
  if (!vibUsable(t) || S.dir === 0 || S.walking) { S.vibRun = null; return; }
  if (S.vibMove) {
    if (!S.vibRun) {
      // 止まっていた駅から走り出すので、目標は今いる駅 (ホームの中で中心を過ぎていても前方に数える) の次の停車駅
      const nx = stationsAhead(2).find((a) => a.dist > VIB_TARGET_MIN);
      // 走っている途中で GPS が切れたなら、速度は直前の GPS の値のまま (地上の路線の短いトンネルで、
      // 時速 45 km も 102 km も一律に 70 km へ寄せていた)
      const coast = S.speed >= STOP_V;
      S.vibRun = { t0: t, target: nx ? S.s + S.dir * nx.dist : null, coast };
      if (!coast) { S.estStop = null; S.estDecel = 0; }   // 駅から走り出した: GPS が切れた直後の減速の推定は終わり
    }
    const R = S.vibRun;
    if (R.coast) {
      // 減速中に切れると、その減速を続けて駅の手前で止まったことになる (停車駅の 640 m 手前で止まり、手前の通過駅に
      // 着いたとしていた)。揺れているうちはまだ走っているので、次の停車駅までは低速で進める
      const D = R.target != null ? (R.target - S.s) * S.dir : 0;
      if (D > 0) S.speed = Math.max(S.speed, Math.min(EST_CREEP_V, Math.sqrt(2 * DECEL * D)));
      return;
    }
    let vmax = EST_RUN_V;
    if (R.target != null) vmax = Math.min(vmax, Math.sqrt(2 * DECEL * Math.max(0, (R.target - S.s) * S.dir)));
    S.speed = Math.min(vmax, S.speed + EST_RUN_ACC * dt);
  } else if (S.vibRun) {
    // 揺れが止んだ: 止まった。しばらく走った後なら、次の停車駅に着いたとみなす (地下鉄は駅の間で止まることが少なく、
    // 推定の位置は走り出しの見逃しなどで 1 駅分ほど遅れることがあるので、距離が離れていても駅に合わせる)
    const R = S.vibRun;
    if (R.target != null && t - R.t0 >= VIB_RUN_MIN_MS && (R.target - S.s) * S.dir < (R.coast ? VIB_SNAP_COAST_M : VIB_SNAP_M)) {
      S.s = wrapS(PATHS[S.pi], R.target);
    }
    S.speed = 0;
    S.vibRun = null;
  }
}

/** 揺れが取れず (ブラウザなど)、GPS も無い地下にいるか */
function blindTunnel() {
  return !S.vib.length && S.pi >= 0 && S.dir !== 0 && !S.walking && inTunnel(S.s);
}
const inTunnel = (s) => PATHS[S.pi].tn.some((tn) => s >= tn.a - VIB_TUNNEL_PAD && s <= tn.b + VIB_TUNNEL_PAD);

/** 揺れも GPS も無い地下では、地下の停車駅ごとに止まり、EST_DWELL_MS 後に発車するとみて進める
 *  (りんかい線で 13 分間、切れる直前の時速 64 km のまま進み続け、1 駅も着いたことにならなかった)。
 *  駅の近くで粗い位置が届けば coarseFix で合わせる */
function estByStations(t, dt) {
  if (!blindTunnel()) { S.tunRun = null; return; }
  let R = S.tunRun;
  const aim = () => {
    // 止まるのは地下の駅だけ (地上の駅なら、その前に GPS が戻る)
    const nx = stationsAhead(2).find((a) => a.dist > (R && R.go ? VIB_TARGET_MIN : 0));
    if (!nx) return { end: true, target: null };
    const s = S.s + S.dir * nx.dist;
    return { end: false, target: !nx.other && inTunnel(s) ? s : null };
  };
  if (!R) {
    if (S.speed < STOP_V) return;   // 駅で止まっている間に切れた: いつ発車するかは分からない
    R = S.tunRun = { hold: 0, go: false, target: S.estStop && S.estStop.pi === S.pi ? S.estStop.s : null };
    if (R.target == null) R.target = aim().target;
    S.estStop = null; S.estDecel = 0;
  }
  if (R.hold) {
    S.speed = 0;
    if (t < R.hold) return;
    R.go = true;
    const a = aim();
    if (a.end) return;   // 終点
    R.hold = 0; R.target = a.target;
  }
  let vmax = R.go ? Math.min(EST_RUN_V, S.speed + EST_RUN_ACC * dt) : S.speed;
  if (R.target != null) {
    const D = (R.target - S.s) * S.dir;
    if (D <= 3) { S.speed = 0; R.hold = t + EST_DWELL_MS; return; }
    vmax = Math.min(vmax, Math.sqrt(2 * DECEL * D));
  }
  S.speed = vmax;
}

/** 揺れも GPS も無い地下でぽつんと届いた粗い位置 (精度 100 m ほど) の扱い。{s, v} を返す (null なら普通の測位として扱う)。
 *  精度 100 m の位置は駅に着いたころに届き、次の位置が届くまで 1〜2 分同じ位置がくり返されるので、
 *  停車駅の近くの新しい位置なら着いたとみなし、くり返しは使わない */
function coarseFix(fix, s, t) {
  if (!blindTunnel()) return null;
  const same = S.coarsePos && S.coarsePos.lat === fix.lat && S.coarsePos.lon === fix.lon;
  const stay = { s: S.s, v: S.speed };
  if (same) return stay;
  // GPS が切れてすぐなら、切れたときの速度から普通に減速してその位置で止まれるだけの時間がたつまで待つ
  // (時速 88 km で通過した成城学園前の短いトンネルで、着いたことになった)
  if (!S.coarse && (t - S.lastFixAt) / 1000 < Math.abs(s - S.lostS) / Math.max(S.lostV, 1) + S.lostV / (2 * DECEL)) return stay;
  S.coarsePos = { lat: fix.lat, lon: fix.lon };
  const from = S.coarse && S.coarse.pi === S.pi ? S.coarse.s + S.dir * COARSE_NEXT_M : S.lostS;
  const P = PATHS[S.pi];
  let st = null;
  for (const x of P.st) {
    if ((x.s - from) * S.dir < 0 || Math.abs(x.s - s) > COARSE_ST_M || !stopsAt(x.n)) continue;
    if (!st || Math.abs(x.s - s) < Math.abs(st.s - s)) st = x;
  }
  if (!st) return stay;   // 駅でない所の粗い位置は、前の位置が遅れて届いたものと見分けられない
  S.coarse = { pi: S.pi, s: st.s, n: st.n };
  S.tunRun = { hold: t + EST_DWELL_MS, go: false, target: null };
  S.estStop = null; S.estDecel = 0;
  return { s: st.s, v: 0 };
}

/** 駅の近くで一定時間止まったら、その駅に着いたとみなす (次駅の表示をその先の駅にする) */
function updateStop(t) {
  // 一定時間止まったら、そこに駅のある路線を覚えておく (路線を見分けるのに使う。線路から離れていても調べる)
  if (S.speed < STOP_V && S.slowSince && t - S.slowSince >= STOPLINE_HOLD_MS && S.stopLinesAt !== S.slowSince && S.lastFix) {
    S.stopLinesAt = S.slowSince;
    S.stopLines = stationLinesAt(S.lastFix.lat, S.lastFix.lon);
  }
  // 止まったまま (歩く速さで) 止まった所から WALK_M 以上離れたら、歩いて乗り換えた (乗り換え駅で別の路線へ)。
  // 乗る車両が変わるので、止まった位置のずれを捨て、次に列車で走り出すまでは覚えない
  if (S.speed >= WALK_END_V) S.walking = false;
  // 歩くより速い状態が続いた: 列車が動いた。一瞬だけ速いのは GPS のぶれ (歩いている途中に 2 秒だけ時速 12 km、
  // 測位が途切れた後に位置が飛んで一瞬時速 30 km が出た)
  // (速度は GPS の途切れ明けなどに実際より速いまま数秒残ることがあるので、位置の動きも速いときだけ数える)
  if (S.speed < WALK_MAX_V || S.vPosWin <= WALK_MAX_V) S.fastSince = 0;
  else if (!S.fastSince) S.fastSince = t;
  if (S.fastSince && t - S.fastSince >= WALK_MAX_MS) S.walkAnchor = null;
  else if (S.speed < STOP_V && S.lastFix && S.acc <= WALK_ACC) {
    // 止まった所は、精度が良く位置がほとんど動いていないときに記録する (駅に入る最後の時速 4〜8 km のゆっくりした走行は
    // 速度だけ見ると止まっているので、そこから記録すると 40 m 進んだのを歩いたと取り違えた。
    // 精度 20〜30 m の間は止まっていても位置が 40 m ほどずれた)
    if (!S.walkAnchor) {
      if (S.vPosWin != null && S.vPosWin < WALK_STILL_V && S.acc <= WALK_ANCHOR_ACC) S.walkAnchor = { lat: S.lastFix.lat, lon: S.lastFix.lon };
    }
    // 直近の位置の動きが歩くより速ければ、GPS の速度が一瞬 0 になっただけの走行中 (発車して時速 30 km 近くで
    // 速度の抜けた測位があり、歩いたと判定した)
    else if (!S.walking && S.vPosWin != null && S.vPosWin <= WALK_MAX_V && geoDist(S.walkAnchor, S.lastFix) > WALK_M) {
      startWalk('歩いて移動した');
    }
  }
  const P = PATHS[S.pi];
  if (!P) { S.stopSt = null; if (S.speed >= STOP_V) S.slowSince = 0; else if (!S.slowSince) S.slowSince = t; return; }
  const acc = Math.min(S.acc || 0, 100);
  if (S.stopSt && (S.stopSt.pi !== S.pi || stationGap(P, S.stopSt, acc) > 200)) S.stopSt = null;
  if (S.speed >= STOP_V) { S.slowSince = 0; return; }
  if (!S.slowSince) S.slowSince = t;
  if (t - S.slowSince < STOP_HOLD_MS) return;
  let best = null, bd = Infinity;
  for (const st of P.st) {
    const g = stationGap(P, st, acc);
    const d = Math.abs(ringDiff(P, st.s, S.s));
    if (g <= 0 && d < bd) { best = st; bd = d; }
  }
  if (best) {
    if (!S.stopSt || S.stopSt.n !== best.n) {
      const off = (S.s - best.s) * (S.dir || 1);
      logEvent('arrive', best.n, S.est ? (S.coarse && S.coarse.n === best.n ? '推定 (粗い位置)' : '推定 (GPS なし)') : `中心から ${Math.round(off)} m`);
      S.arrivedAt = t;
      // 推定で止めた位置は測っていないので、止まる位置のずれには使わない
      S.arrivedOff = S.dir !== 0 && Math.abs(off) <= STOP_OFF_MAX && !S.walking && !S.est;
      if (S.arrivedOff) S.stopOffs.push(off);
    }
    S.stopSt = { pi: S.pi, s: best.s, a: best.a, b: best.b, n: best.n };
    // 揺れも位置も無く、止まるはずとみて止めただけの駅は、種別の手がかりにしない
    if (!(S.tunRun && !(S.coarse && S.coarse.n === best.n))) typeEvidence(best.n, true);
  }
}

/** その地点の近くに駅 (ホーム ± STOPLINE_R) のある路線 */
function stationLinesAt(lat, lon) {
  // 路線ごとに、いちばん近いホームまでのパス上の距離
  const gaps = new Map();
  for (const c of candidates(lat, lon, STOPLINE_R)) {
    const P = PATHS[c.pi];
    for (const st of P.st) {
      const d = ringDiff(P, c.s, st.s);
      const wide = st.b - st.a > 20;
      const g = Math.max(0, (wide ? st.a - st.s : 0) - d, d - (wide ? st.b - st.s : 0));
      if (!(gaps.get(c.line) <= g)) gaps.set(c.line, g);
    }
  }
  const out = new Set();
  const min = Math.min(Infinity, ...gaps.values());
  if (min > STOPLINE_R) return out;
  // 近くの駅の手前で止まったときは、そのすぐ先の別の路線の駅も数える (信号待ちで、隣のホームだけが範囲に入ることがある)
  const lim = Math.max(STOPLINE_R, min + STOPLINE_REL);
  for (const [line, g] of gaps) if (g <= lim) out.add(line);
  return out;
}

/** 最後に止まった所が駅で、その路線の駅がそこに無い (手で選んだ路線・運転系統の通る路線は除く) */
function lacksStopStation(line) {
  if (!S.stopLines || !S.stopLines.size || S.stopLines.has(line) || line === S.pinnedLine) return false;
  const rl = S.routeNow ? routeLines(S.routeNow) : null;
  return !(rl && rl.has(line));
}

// ------------------------------------------------------------ 種別 (停車駅のパターン)
/** 今の路線の種別データ (無ければ null) */
function lineTypes() {
  const P = PATHS[S.pi];
  if (!P) return null;
  const T = TYPES[lineLabel(P.line)];
  if (!T || !T.order || !T.order.length) return null;
  if (S.typeLine !== P.line) {
    // 路線が変わったら判定をやり直す。ただし運転系統で乗り入れた (京浜東北線が東北線→東海道線) ときは
    // 同じ名前の種別が新しい路線にもあれば引き継ぐ
    const keep = S.routeNow && T.order.includes(S.routeNow) ? S.routeNow : null;
    // 線路がつながった先へそのまま走った (歩いて乗り換えていない) なら、前の路線の種別の候補のうち、
    // 新しい路線にも同じ名前があるものを引き継ぐ (小田急の快速急行が相模大野で江ノ島線→小田原線へ入ると
    // 各停〜快急に戻っていた)。歩いたときは typeLine を null にしてあるので、引き継がない
    const carry = !keep && S.typeLine != null && S.typeCands ? S.typeCands.filter((c) => T.order.includes(c)) : [];
    const sel = keep ? (S.typeSel === keep ? keep : null)
      : carry.length && S.typeSel && T.order.includes(S.typeSel) ? S.typeSel : null;
    S.typeLine = P.line;
    S.typeSel = sel;
    S.typeCands = keep ? [keep] : carry.length ? carry : [...T.order];
  }
  return T;
}
const typeStops = (T, ty, name) => T.types[ty] === 'all' || T.types[ty].includes(name);
const typeShort = (T, ty) => (T.short && T.short[ty]) || ty;

/** 表示に使う種別: 手動で選んだもの、自動で 1 つに絞れたもの、どちらでもなければ null */
let typeAs = null;   // 駅の並びを求める間だけ、種別をこれとみなす (withType)
function currentType(T) {
  if (!T) return null;
  if (typeAs) return typeAs;
  if (S.typeSel) return S.typeSel;
  if (S.typeCands.length === 1) return S.typeCands[0];
  // 特急は優先度を下げる: 特急以外の候補が 1 つだけ残っていればそれにする
  const ex = new Set(T.express || []);
  const normal = S.typeCands.filter((c) => !ex.has(c));
  return normal.length === 1 ? normal[0] : null;
}

function withType(ty, fn) {
  typeAs = ty;
  try { return fn(); } finally { typeAs = null; }
}
/** 種別が決まっていないときの、特急以外の候補 (特急しか無ければ特急)。一覧の順 */
function normalCands(T) {
  const ex = new Set(T.express || []), all = T.order.filter((c) => S.typeCands.includes(c));
  const normal = all.filter((c) => !ex.has(c));
  return normal.length ? normal : all;
}

/** その駅に止まるか (種別が決まっていなければ、候補のどれかが止まれば止まる扱い) */
function stopsAt(name) {
  if (S.stopOv.has(name)) return S.stopOv.get(name);   // 手で決めた駅は種別より優先
  const T = lineTypes();
  if (!T) return true;
  const ty = currentType(T);
  if (ty) return typeStops(T, ty, name);
  return S.typeCands.some((c) => typeStops(T, c, name));
}

/** 駅に止まった (stopped=true) / 通過した (false) ことから種別の候補を絞る */
function typeEvidence(name, stopped) {
  const T = lineTypes();
  if (!T || !S.typeCands) return;
  if (S.stopOv.has(name)) return;   // 手で決めた駅 (種別と違う停まり方をする列車) は種別の判定に使わない
  if (!Object.values(T.types).some((v) => v === 'all' || v.includes(name)) && !stopped) return;
  const next = S.typeCands.filter((c) => typeStops(T, c, name) === stopped);
  // どれにも当てはまらない (臨時停車・データの誤りなど) ときは候補を全部に戻す
  S.typeCands = next.length ? next : [...T.order];
}

/** 駅の範囲 (ホーム ± 50 m。範囲の無いデータでは中心 ± 170 m) を、一度も 30 km/h 未満に
 *  ならずに抜けたら通過とみなす。止まる列車も先頭車ならホームの中心は速いまま過ぎるので、範囲全体で見る */
const PASS_V = 8;
function checkPassing(P, v) {
  if (S.dir === 0) { S.passCheck = null; return; }
  const inside = P.st.find((st) => {
    const lo = st.b - st.a > 20 ? st.a - 50 : st.s - 170, hi = st.b - st.a > 20 ? st.b + 50 : st.s + 170;
    return S.s >= lo && S.s <= hi;
  });
  const pc = S.passCheck;
  if (pc && (pc.pi !== S.pi || pc.n !== (inside && inside.n))) {
    // 範囲を出た: 進行方向の先へ抜け、ずっと速く、推定も挟まず、そこで停車もしていなければ通過
    const ahead = (S.s - pc.s) * S.dir > 0;
    // 駅の範囲に外から入るところを見ていない (範囲の中で測位を始めた) ときは、止まったかどうか分からないので使わない
    if (pc.pi === S.pi && ahead && pc.fromOutside && pc.minV > PASS_V && !pc.est && !(S.stopSt && S.stopSt.n === pc.n)) {
      typeEvidence(pc.n, false);
      logEvent('pass', pc.n, `最低 ${Math.round(pc.minV * 3.6)} km/h`);
    }
    S.passCheck = null;
  }
  if (inside) {
    if (!S.passCheck) S.passCheck = { pi: S.pi, n: inside.n, s: inside.s, minV: v, est: false, fromOutside: S.passOutside };
    else S.passCheck.minV = Math.min(S.passCheck.minV, v);
  }
  S.passOutside = !inside;   // 直前の位置が駅の範囲の外だったか
}

/** 現在位置が駅とみなす範囲からどれだけ外れているか [m] (0 以下なら範囲内)
 *  長い編成の端に乗っていると駅の中心から 150 m 以上離れるので、ホームの範囲で判定する */
function stationGap(P, st, acc) {
  const d = ringDiff(P, S.s, st.s);           // 駅の中心から見た現在位置 (パスの向き)
  if (st.b - st.a > 20) {
    // 中心を過ぎてから止まったなら駅に止まったとみてよい。手前は駅の外の信号待ちがあるので広げない
    const past = d * S.dir > 0;
    const m = (past ? STOP_MARGIN_PAST : STOP_MARGIN) + acc;
    return Math.max((st.a - st.s) - m - d, d - (st.b - st.s) - m);
  }
  return Math.abs(d) - (STOP_RADIUS + acc);
}

/** 推定に入るとき、直前に減速していたらその減速を続ける (駅に止まる途中で GPS が途切れた場合) */
function recentDecel() {
  const pts = S.hist.filter((h) => !h.est && h.t >= S.lastFixAt - 8000);
  if (pts.length < 3) return 0;
  const mt = pts.reduce((a, h) => a + h.t, 0) / pts.length, mv = pts.reduce((a, h) => a + h.v, 0) / pts.length;
  let num = 0, den = 0;
  for (const h of pts) { num += (h.t - mt) / 1000 * (h.v - mv); den += ((h.t - mt) / 1000) ** 2; }
  const slope = den > 0 ? num / den : 0;
  return slope < -0.15 ? Math.min(-slope, 1.2) : 0;
}

/** GPS が途切れている間、直前の速度のまま線路上を進める */
function tick() {
  const t = now();
  let dt = S.lastTick ? Math.max(0, (t - S.lastTick) / 1000) : 0;   // 遅れて届いた分を処理するときは時刻が戻る
  if (NATIVE && S.running && !lateT) {
    // 止められていた直後: まとめて届く測位を先に処理する (先に推定すると、止まっていた間を直前の速度で進めてしまう)
    if (dt * 1000 > FREEZE_MS) lateSeen = Date.now();
    if (catchingUp()) { S.lastTick = t; return; }
  }
  S.lastTick = t;
  if (!S.running) return;
  if (!NATIVE && document.hidden) return;   // ブラウザは裏で位置が来ないので推定もしない
  if (S.lastFixAt && t - S.lastFixAt > GPS_LOST_MS) {
    if (!S.est) {
      S.estDecel = recentDecel(); S.estStop = estStopTarget(); S.lostS = S.s; S.lostV = S.speed;
      // 途切れたと分かるまでの数秒も進んでいる (時速 90 km なら 75 m)
      dt = Math.min((t - S.lastFixAt) / 1000, 10);
    }
    if (S.passCheck) S.passCheck.est = true;
    S.est = true;
    if (S.estDecel) S.speed = Math.max(0, S.speed - S.estDecel * dt);
    estByVib(t, dt);
    estByStations(t, dt);
    // 停車駅へ入るところで途切れたなら、その駅で止まるように減速する
    if (S.estStop && S.estStop.pi === S.pi) {
      const D = (S.estStop.s - S.s) * S.dir;
      S.speed = Math.min(S.speed, Math.sqrt(2 * S.estStop.a * Math.max(0, D)));
    }
    if (S.pi >= 0 && S.dir !== 0) {
      const P = PATHS[S.pi];
      S.s = wrapS(P, S.s + S.dir * S.speed * dt);
    }
    S.sVar += (3 * dt) ** 2;
    const last = S.hist[S.hist.length - 1];
    if (!last || t - last.t >= 1000) { pushHist(t, S.speed, true); logRow({ t, k: 'est', ...logState(t) }); }
    updateStop(t);
  }
}

/** GPS が途切れたとき、次の停車駅へ入るところなら、止まる位置 {pi, s, a: 減速度} を返す。
 *  町田のように屋根のある駅へ時速 30 km で入るところで 90 秒途切れ、直前の速度のまま駅を過ぎて
 *  着いたことが分からなかった。通過する列車を止めないよう、EST_STOP_V より遅いときだけにする */
function estStopTarget() {
  const P = PATHS[S.pi];
  if (!P || S.dir === 0 || S.speed > EST_STOP_V) return null;
  const nx = stationsAhead(1)[0];
  if (!nx || nx.other) return null;
  const st = P.st.find((x) => x.n === nx.n && aheadDist(x, S.s, S.dir) === nx.dist);
  if (!st) return null;
  // 止まる位置: 駅の中心 + この乗車で止まった位置のずれ。ずれは駅ごとに ±40 m ほどばらつくので、
  // 今の速度から普通の減速 (DECEL) で止まれる位置より手前なら、そこまで延ばす。ホームの先端は越えない
  const v2 = S.speed * S.speed;
  const front = st.b - st.a > 20 ? (S.dir > 0 ? st.b : st.a) : st.s + S.dir * STOP_OFF_MAX;
  const dFront = (front - S.s) * S.dir;
  if (dFront <= 0 || v2 / (2 * dFront) > A_MAX) return null;   // もうホームの中では止まれない
  const D = Math.min(dFront, Math.max((st.s - S.s) * S.dir + stopOffset(), v2 / (2 * DECEL)));
  return { pi: S.pi, s: S.s + S.dir * D, a: D > 0 ? Math.max(DECEL, v2 / (2 * D)) : DECEL };
}

function pushHist(t, v, est) {
  S.hist.push({ t, v, est });
  while (S.hist.length && S.hist[0].t < t - HIST_MAX_SEC * 1000) S.hist.shift();
}

// ------------------------------------------------------------ 計算
/** 進行方向の先にある駅 [{n, dist}] */
/** 進行方向の先にある、止まる駅 n 個 [{n, dist}] */
function stationsAhead(n) {
  return stationsAheadAll(n).filter((a) => a.stop);
}

/** 進行方向の先にある駅を、止まる駅が n 個になるまで通過駅も含めて [{n, dist, stop}] */
/** 進む向きに見た駅の中心までの距離。中心を過ぎても、止まるまで (止まれば stopSt で外れる) か
 *  ホームの先端を STOP_MARGIN_PAST 過ぎるまでは、前方の駅 (距離 1 m) とする。前の方の車両に乗っていると
 *  入線中に中心を過ぎ、止まる前に次の駅へ切り替わっていた (上りで止まる 20 秒前、時速 15〜36 km) */
function aheadDist(st, s, dir) {
  const d = (st.s - s) * dir;
  if (d > 0) return d;
  const far = st.b - st.a > 20 ? (dir > 0 ? st.b - st.s : st.s - st.a) : STOP_OFF_MAX;
  return -d < far + STOP_MARGIN_PAST ? 1 : d;
}

/** 種別が決まっていない間は、候補のうち 1 つ (代表) が通る経路で並べ、止まるかどうかは候補のどれかが止まれば止まる扱いにする。
 *  経路まで候補を混ぜると、どの列車とも違う並びになった (東海道本線と湘南新宿ラインの快速が候補のとき、
 *  横浜の次が武蔵小杉、その次が品川。湘南新宿ラインの快速と特別快速が候補のとき、西大井の次が品川) */
function stationsAheadAll(n) {
  return leadRoute(n).list;
}

/** 種別が決まっていないとき、駅の並びの代表にする候補とその並び {lead, list}。
 *  一覧の順で、今の路線をそのまま進むものを優先する (別の路線へ離れる系統を代表にすると、離れた先の駅が並ぶ)。
 *  代表の並びが途中で終わり、候補を混ぜた並びより止まる駅が少なくなるものは使わない。どれもだめなら混ぜた並び (lead は null) */
function leadRoute(n) {
  const mixed = stationsOnRoute(n);
  const T = lineTypes(), P = PATHS[S.pi];
  if (!T || S.dir === 0 || currentType(T)) return { lead: null, list: mixed };
  const need = mixed.filter((a) => a.stop).length;
  const cands = normalCands(T), leaves = new Map(cands.map((c) => [c, withType(c, () => !!routeContinuation(P))]));
  for (const lead of [...cands.filter((c) => !leaves.get(c)), ...cands.filter((c) => leaves.get(c))]) {
    const list = [];
    let stops = 0;
    for (const a of withType(lead, () => stationsOnRoute(n))) {
      if (stops >= n) break;
      const stop = a.other ? a.stop : stopsAt(a.n);   // 系統が離れた先の駅は、今の路線の種別の表には無い
      list.push({ ...a, stop });
      if (stop) stops++;
    }
    if (stops >= need) return { lead, list };
  }
  return { lead: null, list: mixed };
}

/** 代表と違う経路へ進む候補 [{types: [種別], after: 直前の駅 (無ければ null), n: その次に止まる駅}] */
function otherRoutes(list) {
  const { lead } = leadRoute(5);
  if (!lead || !list.length) return [];
  const names = new Set(list.map((a) => a.n)), end = list[list.length - 1].dist, res = [];
  for (const c of normalCands(lineTypes())) {
    if (c === lead) continue;
    let after = null;
    for (const a of withType(c, () => stationsOnRoute(5))) {
      if (!a.stop || a.dist > end) continue;
      if (names.has(a.n)) { after = a.n; continue; }
      const same = res.find((r) => r.n === a.n && r.after === after);
      if (same) same.types.push(c); else res.push({ types: [c], after, n: a.n });
      break;
    }
  }
  return res;
}

function stationsOnRoute(n) {
  const P = PATHS[S.pi];
  if (!P || S.dir === 0) return [];
  const out = [];
  let stops = 0;
  const list = S.dir > 0 ? P.st : [...P.st].reverse();
  const here = S.stopSt && S.stopSt.pi === S.pi ? S.stopSt.s : null;
  const push = (st, d) => {
    if (d <= 0 || st.s === here || stops >= n) return;
    const stop = stopsAt(st.n);
    out.push({ n: st.n, dist: d, stop });
    if (stop) stops++;
  };
  // 運転系統が別の路線へ続く (京浜東北線は東京で東北線→東海道線、横浜で根岸線へ) なら、
  // 今の路線は系統が離れる駅までにして、その先は系統の停車駅の並びで続ける
  const rc = routeContinuation(P);
  for (const st of list) {
    const d = aheadDist(st, S.s, S.dir);
    if (rc && d > rc.dEnd + 1) continue;
    push(st, d);
  }
  if (rc) {
    const names = new Set(out.map((a) => a.n));
    if (S.stopSt) names.add(S.stopSt.n);
    let prev = rc.endPos, off = rc.dEnd;
    for (const [lab, nm] of rc.next) {
      if (stops >= n) break;
      const p = STATION_POS.get(`${lab}|${nm}`);
      if (!p) continue;
      off += p.pi === prev.pi ? Math.abs(p.s - prev.s) : geoDist(prev, p);
      prev = p;
      if (names.has(nm) || nm === rc.endName) continue;
      names.add(nm);
      const stop = S.stopOv.get(nm) !== false;   // 系統の停車駅だが手で通過にした駅は通過
      out.push({ n: nm, dist: off, stop, other: lab });
      if (stop) stops++;
    }
    return out;
  }
  if (P.loop) { for (const st of list) push(st, (st.s - S.s) * S.dir + P.len); return out; }   // 環状線は一周して続ける
  // パスの端まで来たら、同じ路線のつながる別のパスへ続ける (スイッチバックやデータの切れ目)
  let cur = S.pi, exitEnd = S.dir > 0 ? 1 : 0, off = S.dir > 0 ? P.len - S.s : S.s;
  const seen = new Set([cur]), names = new Set(out.map((a) => a.n));
  if (here != null && S.stopSt) names.add(S.stopSt.n);
  for (let hop = 0; hop < 3 && stops < n; hop++) {
    const lk = pathLink(cur, exitEnd);
    if (!lk || seen.has(lk.qi)) break;
    seen.add(lk.qi);
    const Q = PATHS[lk.qi];
    off += lk.gap;
    const qs = lk.entry === 0 ? Q.st : [...Q.st].reverse();
    for (const st of qs) {
      if (names.has(st.n)) continue;
      names.add(st.n);
      push(st, off + (lk.entry === 0 ? st.s : Q.len - st.s));
    }
    off += Q.len; cur = lk.qi; exitEnd = 1 - lk.entry;
  }
  // 別のパスの途中で分かれる・合流する線路もたどって探し直す
  // (鶴見付近: 東海道線の本線のパスが品鶴線のパスの途中で切れ、川崎へ向かうパスがその途中から分かれている)。
  // 分かれ方の判断で今まで出ていた駅が変わらないよう、止まる駅を前から比べて、初めて違う駅が
  // より近いか、違う駅が無く止まる駅が増えるときだけ使う (端どうしのつなぎで遠回りして、ずっと先の駅を出していた)
  const nm2 = new Set();
  if (here != null) nm2.add(S.stopSt.n);
  const alt = [];
  let altStops = 0;
  for (const a of routeAhead(S.pi, S.s, S.dir, 0, 0, new Set([S.pi]), nm2, n)) {
    if (altStops >= n) break;
    alt.push({ n: a.n, dist: a.dist, stop: a.stop });
    if (a.stop) altStops++;
  }
  const s0 = out.filter((a) => a.stop), s1 = alt.filter((a) => a.stop);
  for (let i = 0; i < Math.min(s0.length, s1.length); i++) {
    if (s0[i].n === s1[i].n) continue;
    if (i === 0) return s1[0].dist < s0[0].dist - 1 ? alt : out;
    // 途中から違う (ある駅の次が A か B か) なら、直前の同じ駅から見てずっと近いときだけ
    const c = s0[i - 1].dist;
    return s1[i].dist - c < (s0[i].dist - c) * MID_RATIO ? alt : out;
  }
  return s1.length > s0.length ? alt : out;
}

/** パス pi を s0 から dir の向きに進んだときの駅 [{n, dist, stop, d}] (dist は off から数える)。
 *  パスを出たら続くパスへ移る。行き先が複数あるときは止まる駅が近い方、同じなら止まる駅が多い方 */
const ROUTE_DEPTH = 3;
let MID_RATIO = 0.35;   // 途中で分かれる方を選ぶのは、分かれた点から最初に止まる駅までが、そのまま進む方のこの割合未満のとき
function routeAhead(pi, s0, dir, off, depth, seen, names, need) {
  const P = PATHS[pi];
  const own = [], nm = new Set(names);
  for (const st of dir > 0 ? P.st : [...P.st].reverse()) {
    const d = depth === 0 ? aheadDist(st, s0, dir) : (st.s - s0) * dir;
    // 今いるパスは前方の駅だけ。乗り移った先は、乗り移った点にある駅も含める
    if ((depth === 0 ? d <= 0 : d < -1) || nm.has(st.n)) continue;
    nm.add(st.n);
    own.push({ n: st.n, dist: off + Math.max(0, d), stop: stopsAt(st.n), d });
  }
  const count = (l) => l.reduce((k, a) => k + (a.stop ? 1 : 0), 0);
  if (depth >= ROUTE_DEPTH || need <= 0) return own;
  // 止まる駅がこのパスだけで足りても、need 番目に止まる駅より手前で分かれる線路は調べる
  // (このパスだけで必要な数の駅がそろっても、途中で分かれる別の線路の方が実際の経路のことがある)
  const ownStops = own.filter((a) => a.stop);
  const reach = ownStops.length >= need ? ownStops[need - 1].d : Infinity;
  // 最初に止まる駅が別の駅なら近い方。同じ駅 (スイッチバックの早岐・藤沢で、そのまま進む線路と折り返す線路) なら
  // 止まる駅が多い方 (そのまま進む方は駅の先で行き止まりになる)
  const better = (a, b) => {
    const sa = a.find((x) => x.stop), sb = b.find((x) => x.stop);
    if (!sa !== !sb) return !!sa;
    if (sa && sa.n !== sb.n && Math.abs(sa.dist - sb.dist) >= 1) return sa.dist < sb.dist;
    if (count(a) !== count(b)) return count(a) > count(b);
    if (sa) return false;   // 同じ駅で数も同じなら先に見た方 (向きを確かめたつながりを先に見る)
    return a.length > b.length;
  };
  const via = (o) => {
    const head = own.filter((a) => a.d <= o.dP + 1);
    const hn = new Set([...names, ...head.map((a) => a.n)]);
    return head.concat(routeAhead(o.qi, o.sQ, o.dQ, off + o.dP + o.gap, depth + 1,
      new Set([...seen, o.qi]), hn, need - count(head)));
  };
  const tr = pathTransitions(pi, s0, dir).filter((o) => !seen.has(o.qi) && o.dP < reach);
  if (!tr.length) return own;
  let best = own;
  for (const o of tr) if (!o.mid) { const l = via(o); if (better(l, best)) best = l; }
  // 途中で分かれるパスは、分かれた点から見て、分かれた方が止まる駅がずっと近い (MID_RATIO) ときだけ選ぶ
  // (鶴見付近: 東海道線の本線のパスが品鶴線のパスの途中で切れ、川崎へ向かうパスがその途中から分かれている。
  //  そのまま品鶴線を進むと 品川 まで止まる駅が無い)。どちらにも進めるので、近さに差が無ければそのまま進む方
  const firstAfter = (l, at) => { const a = l.find((x) => x.stop && x.dist > at + 1); return a ? a.dist - at : Infinity; };
  for (const o of tr) {
    if (!o.mid) continue;
    const at = off + o.dP;
    const l = via(o), f = firstAfter(l, at), straight = firstAfter(best, at);
    if (f < straight * MID_RATIO) best = l;
  }
  return best;
}

/** パス pi を s0 から dir の向きに進む先で乗り移れる同じ路線のパス [{qi, sQ, dQ, dP, gap, mid}]。
 *  dP: 乗り移る点までの距離、sQ・dQ: 乗り移った先の位置と向き、mid: 今のパスの途中で分かれる */
const TR_D = 40, TR_ALONG = 100;
function pathTransitions(pi, s0, dir) {
  const P = PATHS[pi], res = [];
  for (const t of rawTransitions(pi)) {
    const dP = (t.sP - s0) * dir;
    if (dP < -1) continue;   // 後ろ
    // 進む向きと、乗り移った先の向きが 60 度以内か
    const tx = t.pT.x * dir, ty = t.pT.y * dir;
    const dot = tx * t.qT.x + ty * t.qT.y;
    let dQ = t.dQ;
    if (dQ === 0) { if (Math.abs(dot) < 0.5) continue; dQ = Math.sign(dot); }
    else if (dot * dQ < 0.5) continue;
    res.push({ qi: t.qi, sQ: t.sQ, dQ, dP: Math.max(0, dP), gap: t.gap, mid: t.mid });
  }
  // 端どうしが離れているもの (スイッチバックなど。向きは見ない)
  const lk = pathLink(pi, dir > 0 ? 1 : 0);
  if (lk) res.push({ qi: lk.qi, sQ: lk.entry ? PATHS[lk.qi].len : 0, dQ: lk.entry ? -1 : 1,
    dP: dir > 0 ? P.len - s0 : s0, gap: lk.gap, mid: false });
  return res;
}

/** パス pi と同じ路線のパスが接する点 (向きを問わない)。
 *  Q の端が pi の途中にある (pi から分かれる)・pi の端が Q の途中にある (pi が Q に合流する) の 2 通り */
const trCache = new Map();
function rawTransitions(pi) {
  if (trCache.has(pi)) return trCache.get(pi);
  const P = PATHS[pi], out = [];
  PATHS.forEach((Q, qi) => {
    if (qi === pi || Q.line !== P.line || Q.loop || !Q.st.length) return;
    for (const entry of [0, 1]) {
      const sQ = entry ? Q.len : 0;
      const pr = projectOnPath(P, pointAt(Q, sQ));
      if (pr.d > TR_D) continue;
      const probe = pointAt(Q, entry ? Math.max(0, Q.len - 1000) : Math.min(Q.len, 1000));
      if (distToPath(P, probe) < TR_ALONG) continue;   // P に沿っている (並走する別の線路)
      // P の端の近くなら端から乗り移るものとして扱う (端の手前の駅を落とさないため)
      const atEnd = pr.s <= 50 ? 0 : pr.s >= P.len - 50 ? P.len : null;
      out.push({ mid: atEnd == null, qi, sP: atEnd ?? pr.s, sQ, dQ: entry ? -1 : 1, gap: pr.d,
        pT: tangent(P, pr.s), qT: tangent(Q, sQ) });
    }
    for (const end of [0, 1]) {
      const sP = end ? P.len : 0;
      const pr = projectOnPath(Q, pointAt(P, sP));
      if (pr.d > TR_D) continue;
      out.push({ mid: false, qi, sP, sQ: pr.s, dQ: 0, gap: pr.d, pT: tangent(P, sP), qT: tangent(Q, pr.s) });
    }
  });
  trCache.set(pi, out);
  return out;
}

/** パス上の位置 s での向き (s が増える向きの単位ベクトル、東が x・北が y) */
function tangent(P, s) {
  const a = pointAt(P, Math.max(0, s - 30)), b = pointAt(P, Math.min(P.len, s + 30));
  const x = (b.lon - a.lon) * R_LON * Math.cos(a.lat * Math.PI / 180), y = (b.lat - a.lat) * R_LAT;
  const L = Math.hypot(x, y) || 1;
  return { x: x / L, y: y / L };
}

/** 運転系統が今の路線を離れて別の路線へ続くとき、{dEnd: 離れる駅までの距離, endName, endPos, next: その先の [[路線, 駅名]]}。
 *  系統が決まっていない・今の路線で系統が終わる・もう離れる駅を過ぎている ときは null */
function routeContinuation(P) {
  const name = currentRoute();
  const seq = name && ROUTES[name];
  if (!seq) return null;
  const lab = lineLabel(P.line);
  const sOf = (nm) => { const st = P.st.find((x) => x.n === nm); return st ? st.s : null; };
  const idx = [];
  seq.forEach(([l, nm], i) => { if (l === lab && sOf(nm) != null) idx.push(i); });
  if (!idx.length) return null;
  // 系統の並びの向きと進行方向が合っているか (並びの先頭→末尾がパス上で進行方向か)
  const i0 = idx[0], i1 = idx[idx.length - 1];
  let fwd = (sOf(seq[i1][1]) - sOf(seq[i0][1])) * S.dir > 0;
  if (idx.length === 1) {
    // このパスに系統の駅が 1 つだけ (湘南新宿ラインの快速は、品鶴線のパスでは武蔵小杉だけ) なら、
    // 並びの前後の駅のうち、進むと近づく方へ向かっている
    const here = pointAt(P, S.s), ahead = pointAt(P, Math.max(0, Math.min(P.len, S.s + S.dir * 200)));
    const gain = (e) => { const q = e && STATION_POS.get(`${e[0]}|${e[1]}`); return q ? geoDist(ahead, q) - geoDist(here, q) : Infinity; };
    const ga = gain(seq[i0 + 1]), gb = gain(seq[i0 - 1]);
    if (Math.min(ga, gb) >= 0) return null;
    fwd = ga < gb;
  }
  const exit = fwd ? i1 : i0;
  const next = fwd ? seq.slice(exit + 1) : seq.slice(0, exit).reverse();
  if (!next.some(([l]) => l !== lab)) return null;   // この路線で終わる
  const endName = seq[exit][1], sEnd = sOf(endName);
  const dEnd = (sEnd - S.s) * S.dir;
  if (dEnd < -200) {
    // 離れる駅を過ぎた。系統の次の駅に近づいている間は、まだその途中とみなす (湘南新宿ラインの快速は武蔵小杉の次が
    // 山手線の大崎。その間の西大井を過ぎると、今の路線をそのまま進む品川が次になっていた)
    const nx = next.map(([l, nm]) => l !== lab && STATION_POS.get(`${l}|${nm}`)).find((p) => p);
    const here = pointAt(P, S.s), end = pointAt(P, sEnd), ahead = pointAt(P, Math.max(0, Math.min(P.len, S.s + S.dir * 200)));
    if (!nx || geoDist(here, nx) >= geoDist(end, nx) || geoDist(ahead, nx) >= geoDist(here, nx)) return null;
    return { dEnd: 0, endName, endPos: { pi: S.pi, s: S.s, ...here }, next };
  }
  return { dEnd: Math.max(0, dEnd), endName, endPos: { pi: S.pi, s: sEnd, ...pointAt(P, sEnd) }, next };
}

/** パス pi の端 (0=始点, 1=終点) から続く同じ路線の別のパス {qi, entry (0=始点から入る / 1=終点から), gap [m]}。
 *  データでは、スイッチバック (藤沢など) や一部の区間でパスが切れているので、端どうしが近いものをつなぐ。
 *  入った先がすぐ元のパスに沿って戻る (並走する別の線路・折り返し線) ものは除く */
const LINK_MAX = 1000;
const linkCache = new Map();
function pathLink(pi, end) {
  const key = pi * 2 + end;
  if (linkCache.has(key)) return linkCache.get(key);
  const P = PATHS[pi];
  const e = pointAt(P, end ? P.len : 0);
  let best = null;
  PATHS.forEach((Q, qi) => {
    if (qi === pi || Q.line !== P.line || Q.loop || !Q.st.length) return;
    for (const entry of [0, 1]) {
      const q = pointAt(Q, entry ? Q.len : 0);
      const gap = geoDist(e, q);
      if (gap > LINK_MAX || (best && gap >= best.gap)) continue;
      const probe = pointAt(Q, entry ? Math.max(0, Q.len - 1000) : Math.min(Q.len, 1000));
      if (distToPath(P, probe) < 250) continue;   // 元のパスに沿っている
      best = { qi, entry, gap };
    }
  });
  linkCache.set(key, best);
  return best;
}
function geoDist(a, b) {
  return Math.hypot((a.lon - b.lon) * R_LON * Math.cos(a.lat * Math.PI / 180), (a.lat - b.lat) * R_LAT);
}
/** 点からパスまでの最短距離 [m] */
function distToPath(P, p) { return projectOnPath(P, p).d; }
/** 点をパスに投影する {d: 距離 [m], s: パス上の位置 [m]} */
function projectOnPath(P, p) {
  const cl = Math.cos(p.lat * Math.PI / 180);
  let best = { d: Infinity, s: 0 };
  for (let k = 0; k < P.lon.length - 1; k++) {
    const ax = (P.lon[k] - p.lon) * R_LON * cl, ay = (P.lat[k] - p.lat) * R_LAT;
    const dx = (P.lon[k + 1] - P.lon[k]) * R_LON * cl, dy = (P.lat[k + 1] - P.lat[k]) * R_LAT, L2 = dx * dx + dy * dy;
    const t = L2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) best = { d, s: P.cd[k] + t * (P.cd[k + 1] - P.cd[k]) };
  }
  return best;
}

/** 停車中の駅 (updateStop で着いたと判定した駅) */
function stationHere() {
  return S.stopSt && S.stopSt.pi === S.pi ? S.stopSt : null;
}

/** 巡航速度: 直近 5 分の走行中 (10 km/h 超) の速度の上位 15% 点と現在速度の大きい方。
 *  平均にすると停車前後の加減速の遅い区間に引きずられて遅めに出るので、上位の値を使う */
function cruiseSpeed() {
  const t = now();
  const vs = S.hist.filter((h) => h.t > t - 300000 && h.v > 3).map((h) => h.v).sort((a, b) => a - b);
  const hi = vs.length ? vs[Math.floor(vs.length * 0.85)] : 0;
  return Math.max(S.speed, hi);
}

/** 距離 D [m] 先の駅に止まるまでの所要時間 [s]。
 *  今の速度 → 巡航速度まで加速 → 巡航 → 一定減速で停止、とする */
function etaSec(D) {
  const vc = cruiseSpeed();
  if (vc < 1) return null;
  const v0 = Math.min(S.speed, vc);
  const da = (vc * vc - v0 * v0) / (2 * ACCEL), db = vc * vc / (2 * ETA_DECEL);
  if (da + db <= D) return (vc - v0) / ACCEL + (D - da - db) / vc + vc / ETA_DECEL;
  // 巡航速度に届かない: 加速して最高 vp に達したらすぐ減速
  const vp = Math.sqrt((D + v0 * v0 / (2 * ACCEL)) / (1 / (2 * ACCEL) + 1 / (2 * ETA_DECEL)));
  if (vp <= v0) return v0 > 0 ? 2 * D / v0 : null;    // もう減速中
  return (vp - v0) / ACCEL + vp / ETA_DECEL;
}

/** パスに沿って CURVE_STEP おきの、カーブの半径 [m] (Float32Array、ほぼまっすぐなら Infinity)。
 *  半径は前後 CURVE_L1・CURVE_L2 m の 3 点の外接円から求め、大きい方を使う
 *  (線路の継ぎ目の小さな折れは、近い 3 点だけで見ると急カーブに見えるため)。今走っているパスの分だけ求めて持っておく */
const CURVE_STEP = 20, CURVE_L1 = 60, CURVE_L2 = 100;
function curveRadii(P) {
  if (P.curveR) return P.curveR;
  const n = Math.floor(P.len / CURVE_STEP) + 1;
  const xs = new Float64Array(n), ys = new Float64Array(n);
  const cl = Math.cos(P.lat[0] * Math.PI / 180);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const s = i * CURVE_STEP;
    while (j < P.cd.length - 2 && P.cd[j + 1] < s) j++;
    const f = Math.min(1, Math.max(0, (s - P.cd[j]) / ((P.cd[j + 1] - P.cd[j]) || 1)));
    xs[i] = (P.lon[j] + (P.lon[j + 1] - P.lon[j]) * f) * R_LON * cl;
    ys[i] = (P.lat[j] + (P.lat[j + 1] - P.lat[j]) * f) * R_LAT;
  }
  const circ = (a, b, c) => {
    const ab = Math.hypot(xs[b] - xs[a], ys[b] - ys[a]), bc = Math.hypot(xs[c] - xs[b], ys[c] - ys[b]);
    const ca = Math.hypot(xs[a] - xs[c], ys[a] - ys[c]);
    const area2 = Math.abs((xs[b] - xs[a]) * (ys[c] - ys[a]) - (ys[b] - ys[a]) * (xs[c] - xs[a]));
    return area2 > 1e-6 ? ab * bc * ca / (2 * area2) : Infinity;
  };
  const R = new Float32Array(n).fill(Infinity);
  const k1 = CURVE_L1 / CURVE_STEP, k2 = CURVE_L2 / CURVE_STEP;
  for (let i = k2; i < n - k2; i++) R[i] = Math.max(circ(i - k1, i, i + k1), circ(i - k2, i, i + k2));
  return (P.curveR = R);
}

/** 距離 D [m] 先 (今のパスの上、進む向き) の駅に止まるまでの所要時間 [s]。
 *  今の速度から加速し、巡航速度とカーブの制限速度の小さい方を超えずに走り、一定の減速で止まるとして、
 *  道のりに沿って速度の変化を組み立てる。半径 R [m] のカーブは √R m/s (= 3.6√R km/h) 前後で走る
 *  (ログで、半径 300〜600 m のカーブの速度の 90% 点がほぼこの値)。今のパスの先 (別の路線) は制限なし */
const CURVE_R_MAX = 800;               // これより緩いカーブは制限しない [m]
function etaCurveSec(D) {
  const P = PATHS[S.pi];
  const vc = cruiseSpeed();
  if (!P || S.dir === 0 || vc < 1) return etaSec(D);
  const R = curveRadii(P);
  const m = Math.max(2, Math.ceil(D / CURVE_STEP)), dx = D / m;
  const v = new Float64Array(m + 1);
  for (let i = 0; i <= m; i++) {
    const s = P.loop ? wrapS(P, S.s + S.dir * i * dx) : S.s + S.dir * i * dx;
    const k = Math.round(s / CURVE_STEP), r = k >= 0 && k < R.length ? R[k] : Infinity;
    v[i] = r < CURVE_R_MAX ? Math.min(vc, CURVE_V_K * Math.sqrt(r)) : vc;
  }
  v[0] = S.speed;
  for (let i = 1; i <= m; i++) v[i] = Math.min(v[i], Math.sqrt(v[i - 1] ** 2 + 2 * ACCEL * dx));
  v[m] = 0;
  for (let i = m - 1; i >= 1; i--) {
    const b = v[i + 1] < ETA_DECEL_V ? ETA_DECEL_LO : ETA_DECEL_HI;
    v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * b * dx));
  }
  let sec = 0;
  for (let i = 0; i < m; i++) sec += dx / Math.max(0.3, (v[i] + v[i + 1]) / 2);
  return sec;
}

/** 次の停車駅の到着予想 [s]。減速中は、減速を始める前 (巡航中) に出した到着予想時刻を使い続ける
 *  (減速が始まってから出し直すより、巡航中の予想の方が当たりやすいため) */
const etaHold = { n: null, at: 0 };
function nextEtaSec(nx, t) {
  // 次の停車駅が今のパスの上ならカーブを見て、別の路線の先 (運転系統の続き) なら単純な式で
  const D = Math.max(1, nx.dist + stopOffset());
  const e = nx.other ? etaSec(D) : etaCurveSec(D);
  if (isStopped()) { etaHold.n = null; return e; }
  const braking = S.est ? S.estDecel > 0 : accelNow() < -0.15;
  if (braking && etaHold.n === nx.n && etaHold.at > t) return (etaHold.at - t) / 1000;
  if (!braking && e != null) { etaHold.n = nx.n; etaHold.at = t + e * 1000; }
  return e;
}

/** この乗車で止まった位置の、駅の中心からのずれ [m] (2 駅以上止まったら中央値。乗っている車両が前寄りなら正)。
 *  到着予想は駅の中心ではなくこの位置に止まるとして出す (中心から数十 m 先に止まると、予想が十数秒早くなる) */
function stopOffset() {
  const a = S.stopOffs.slice(-7).sort((x, y) => x - y);
  return a.length >= 2 ? a[Math.floor(a.length / 2)] : 0;
}

/** 直近 5 秒の加速度 [m/s^2] (測位の速度の回帰直線の傾き) */
function accelNow() {
  const t = now();
  const pts = S.hist.filter((h) => !h.est && h.t >= t - 5000);
  if (pts.length < 3) return 0;
  const mt = pts.reduce((a, h) => a + h.t, 0) / pts.length, mv = pts.reduce((a, h) => a + h.v, 0) / pts.length;
  let num = 0, den = 0;
  for (const h of pts) { num += (h.t - mt) / 1000 * (h.v - mv); den += ((h.t - mt) / 1000) ** 2; }
  return den > 0 ? num / den : 0;
}

/** 通過駅 x [m] 先に着くまでの時間 [s]。減速は考えず、巡航速度まで加速して巡航する */
function passSec(x) {
  const vc = cruiseSpeed();
  if (vc < 1) return null;
  const v0 = Math.min(S.speed, vc);
  const da = (vc * vc - v0 * v0) / (2 * ACCEL);
  if (x <= da) return (-v0 + Math.sqrt(v0 * v0 + 2 * ACCEL * x)) / ACCEL;
  return (vc - v0) / ACCEL + (x - da) / vc;
}

/** 停車中か (到着予想を時刻ではなく「発車後 約 X 分」で出す) */
const isStopped = () => S.speed < STOP_V;

function tunnelInfo(nextDist) {
  const P = PATHS[S.pi];
  if (!P || S.dir === 0) return null;
  const s = S.s, dir = S.dir;
  const inside = P.tn.find((tn) => s >= tn.a && s <= tn.b) || null;
  let next = null;
  for (const tn of P.tn) {
    const d = dir > 0 ? tn.a - s : s - tn.b;
    if (d > 0 && (!next || d < next.dist)) next = { tn, dist: d };
  }
  let count = 0, total = 0;
  if (nextDist != null) {
    const lo = dir > 0 ? s : s - nextDist, hi = dir > 0 ? s + nextDist : s;
    for (const tn of P.tn) {
      const ov = Math.min(hi, tn.b) - Math.max(lo, tn.a);
      if (ov > 0) { count++; total += ov; }
    }
  }
  return {
    inside, exit: inside ? (dir > 0 ? inside.b - s : s - inside.a) : null,
    next, count, total,
  };
}

/** パス上の位置の [都道府県名, 市区町村名]。分からなければ null、海峡などでは ['', '海上・海底'] */
function cityAt(pi, s) {
  const runs = CITIES && CITIES.paths[pi];   // [開始 m, 番号, 開始 m, 番号, ...]
  if (!runs || !runs.length) return null;
  let k = runs[1];
  for (let i = 2; i < runs.length && runs[i] <= s; i += 2) k = runs[i + 1];
  return k < 0 ? ['', '海上・海底'] : CITIES.names[k];
}

// ------------------------------------------------------------ 表示
const fmtDist = (m) => m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 1 : 2) + ' km' : Math.round(m) + ' m';
const fmtClock = (ms) => new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDur = (s) => s >= 3600 ? `${Math.floor(s / 3600)}時間${Math.round(s % 3600 / 60)}分`
  : `${Math.floor(s / 60)}分${String(Math.round(s % 60)).padStart(2, '0')}秒`;

function render() {
  const t = now();
  $('clock').textContent = fmtClock(t);
  // 速度
  $('speedCard').classList.toggle('est', S.est);
  $('speed').textContent = S.running && (S.lastFixAt || S.est) ? Math.round(S.speed * 3.6) : '--';
  // 短い状態は速度の下に、長い知らせ (測位待ち) は上の帯に出す。走行中は帯を出さず、段がずれないようにする
  let status = '', note = '';
  if (!S.running) note = '停止中';
  else if (!S.lastFixAt) {
    note = '測位待ち';
    status = S.lastSeenAt
      ? `測位待ち… 届いた位置の精度が ±${Math.round(S.acc)} m で粗すぎる（±${ACC_LIMIT} m 以内を待っています）`
      : '測位待ち… 位置がまだ届きません（屋内では取れないことがあります）';
  } else if (S.est) note = `GPS 途切れ ${Math.round((t - S.lastFixAt) / 1000)} 秒\n${S.tunRun ? '駅ごとに止まるとみて' : '直前の速度で'}推定中`;
  else note = `GPS 精度\n±${Math.round(S.acc)} m` + (SIM ? `\n模擬走行 ×${SIM_X}` : '');
  $('status').textContent = status;
  $('gpsNote').textContent = note;

  // 路線
  const P = PATHS[S.pi];
  S.routeNow = currentRoute();
  const ld = lineDisplay(P);
  $('lineName').textContent = ld.main;
  $('lineSub').textContent = ld.sub;
  renderAlts(P);
  renderTypes();

  // 次駅 (次に止まる駅)。その手前の通過駅は距離と通過予想時刻、その先の停車駅は距離だけ
  const aheadAll = stationsAheadAll(5);
  const ahead = aheadAll.filter((a) => a.stop);
  const here = stationHere();
  $('dirLabel').classList.toggle('walk', S.walking);
  $('dirLabel').textContent = S.walking ? '歩行中' + (S.walkReleased && S.walkReleased.length ? `（${S.walkReleased.join('・')}を解除）` : '') :
    !P ? '' : S.dir === 0 ? '進行方向を判定中' :
    (here && S.speed < 2 ? `${here.n} 停車中` : '');
  const estCls = S.est ? 'est-val' : '';
  // 停車駅までの残り距離は、駅の中心ではなく、この乗車で止まった位置のずれ (乗っている位置で決まる) を足した所まで
  const off = stopOffset();
  const stopDist = (a) => Math.max(0, a.dist + off);
  if (ahead.length) {
    const nx = ahead[0];
    $('nextName').textContent = nx.n;
    $('nextDist').textContent = fmtDist(stopDist(nx));
    // 止まる位置の補正をしているときは、そのことと量を出す
    $('nextOff').textContent = off ? `補正 ${off > 0 ? '+' : '−'}${Math.round(Math.abs(off))} m` : '';
    $('nextDist').className = 'big ' + estCls;
    const e = nextEtaSec(nx, t);
    // 停車中はいつ発車するか分からないので、時刻ではなく発車後の所要時間を出す
    $('nextEta').textContent = e == null ? '--'
      : isStopped() ? `発車後 約${fmtDur(e)}` : `${fmtClock(t + e * 1000)}（${fmtDur(e)}）`;
  } else {
    $('nextName').textContent = '--';
    $('nextDist').textContent = '--';
    $('nextEta').textContent = '--';
    $('nextOff').textContent = '';
  }
  // 欄が狭いので、通過駅の時刻は分まで
  const when = (e) => e == null ? '--' : isStopped() ? `発車+${Math.max(1, Math.round(e / 60))}分` : fmtClock(t + e * 1000).slice(0, 5);
  // 実際の順に並べる: 次の停車駅の手前の通過駅 (近い順) を上に小さく、次の停車駅を大きく、その先の停車駅を下に。
  // 縦長にならないように、通過駅は 5 行まで (それより多ければ近い 4 駅と「ほか n 駅を通過」)。
  // その先の停車駅は通過駅と合わせて 4 行まで (通過駅が多いときは次の停車駅が一番下になる)
  const FOLLOW_MAX = 4, PASS_MAX = 5;
  const passAll = ahead.length ? aheadAll.filter((a) => !a.stop && a.dist < ahead[0].dist) : [];
  const passing = passAll.length > PASS_MAX ? passAll.slice(0, PASS_MAX - 1) : passAll;
  const passRows = passing.length + (passAll.length > passing.length ? 1 : 0);
  $('passing').innerHTML =
    passing.map((a) => `<li class="pass"><span><em>通過</em>${esc(a.n)}</span>` +
      `<span class="nums"><span>${fmtDist(a.dist)}</span><span>${when(passSec(a.dist))}</span></span></li>`).join('') +
    (passAll.length > passing.length ? `<li class="pass"><span>… ほか ${passAll.length - passing.length} 駅を通過</span></li>` : '');
  // 2 つ先以降の停車駅は、途中の停車時間が分からないので距離だけ
  $('following').innerHTML =
    ahead.slice(1, 1 + Math.max(0, FOLLOW_MAX - passRows))
      .map((a) => `<li><span>${esc(a.n)}</span><span>${fmtDist(stopDist(a))}</span></li>`).join('');
  // 種別が決まっていないとき、上の並びと違う方へ進む候補も添える。種別の候補が多いうちは出さない
  const shown = new Set(ahead.slice(0, 1 + Math.max(0, FOLLOW_MAX - passRows)).map((a) => a.n));
  const TT = lineTypes();
  const others = TT && S.typeCands && normalCands(TT).length <= OTHER_CANDS_MAX
    ? otherRoutes(aheadAll).filter((o) => o.after == null || shown.has(o.after)) : [];
  $('otherRoutes').textContent = others.map((o) =>
    `${o.types.map((c) => typeShort(TT, c)).join('・')} なら ${o.after ? o.after + ' の次は' : '次は'} ${o.n}`).join('\n');

  // 現在地の市区町村 (線路上の位置から引くので、GPS が途切れていても推定した位置で出る)
  const city = cityAt(S.pi, S.s);
  $('pref').textContent = city ? city[0] : '';
  $('city').textContent = city ? city[1] : '--';
  $('city').classList.toggle('est-val', !!city && S.est);

  // トンネル
  const ti = tunnelInfo(ahead.length ? ahead[0].dist : null);
  for (const k of TN_KEYS) $(k).parentElement.classList.toggle('hide', !settings[k]);
  $('tunnelList').classList.toggle('hide', !TN_KEYS.some((k) => settings[k]));
  if (ti) {
    $('tnInside').textContent = ti.inside
      ? `${ti.inside.n || '名称不明'}（全長 ${fmtDist(ti.inside.b - ti.inside.a)}）を走行中` : '外（地上）';
    $('tnExit').textContent = ti.exit != null ? fmtDist(ti.exit) : '--';
    $('tnNext').textContent = ti.next
      ? `${fmtDist(ti.next.dist)} 先${ti.next.tn.n ? ' ' + ti.next.tn.n : ''}（${fmtDist(ti.next.tn.b - ti.next.tn.a)}）` : 'なし';
    $('tnSection').textContent = ahead.length ? `${ti.count} 本・計 ${fmtDist(ti.total)}` : '--';
  } else {
    for (const k of TN_KEYS) $(k).textContent = '--';
  }

  drawChart(t);
  drawStrip(ahead, aheadAll);
}

/** Android アプリの通知 (速度・次駅・到着予想) を更新する。2 秒に 1 回まで */
let lastNotif = { t: 0, key: '' };
function updateNotification(t) {
  if (!NATIVE || !S.running || t - lastNotif.t < 2000) return;
  const P = PATHS[S.pi];
  const spd = S.lastFixAt || S.est ? `${Math.round(S.speed * 3.6)} km/h` : '測位待ち';
  const title = `${spd}${S.est ? '（推定）' : ''}　${lineDisplay(P).main}`;
  let text = '';
  const ahead = P ? stationsAhead(2) : [];
  const here = stationHere();
  if (here) text += `${here.n} 停車中　`;
  if (ahead.length) {
    const e = nextEtaSec(ahead[0], t);
    text += `次は ${ahead[0].n} ${fmtDist(ahead[0].dist)}` + (e == null ? ''
      : isStopped() ? `（発車後 約${fmtDur(e)}）` : `（${fmtClock(t + e * 1000).slice(0, 5)} 着予想）`);
    if (ahead[1]) text += `\nその次 ${ahead[1].n} ${fmtDist(ahead[1].dist)}`;
  } else if (P) text += S.dir === 0 ? '進行方向を判定中' : '';
  const key = title + text;
  if (key === lastNotif.key) return;
  lastNotif = { t, key };
  TrainLocation.setNotification({ title, text }).catch(() => {});
}

/** 種別の選択ボタン。「自動」は判定中の候補を表示 */
function renderTypes() {
  const box = $('typeChips');
  const T = lineTypes();
  const want = T ? `${S.typeLine}|${S.typeSel}|${S.typeCands.join(',')}` : '';
  if (box.dataset.k === want) return;
  box.dataset.k = want;
  box.innerHTML = '';
  if (!T) {
    if (PATHS[S.pi]) {
      const add = document.createElement('button');
      add.textContent = '＋ 種別と停車駅を設定';
      add.onclick = () => openTypeEditor();
      box.appendChild(add);
    }
    return;
  }
  const auto = document.createElement('button');
  const cur = currentType(T);
  const ex = new Set(T.express || []);
  // 判定中の候補は特急以外を先に、多いときは件数だけ
  const cands = [...S.typeCands].sort((a, b) => ex.has(a) - ex.has(b));
  const guess = cur ? typeShort(T, cur)
    : S.typeCands.length < T.order.length && S.typeCands.length <= 3 ? cands.map((c) => typeShort(T, c)).join('/') + '?'
    : S.typeCands.length < T.order.length ? `候補 ${S.typeCands.length}` : '判定中';
  auto.textContent = `自動: ${guess}`;
  if (!S.typeSel) auto.classList.add('on');
  auto.onclick = () => { if (S.typeSel) logEvent('type', '', '自動に戻す'); S.typeSel = null; box.dataset.k = ''; };
  box.appendChild(auto);
  const pick = (ty) => { S.typeSel = ty; box.dataset.k = ''; logEvent('type', '', `手動で ${ty}`); };
  if (T.order.length > TYPE_BUTTONS_MAX) {
    // 種別が多い路線はプルダウン (特急はまとめて後ろに)
    const sel = document.createElement('select');
    sel.className = 'type-select' + (S.typeSel ? ' on' : '');
    const head = new Option(S.typeSel ? '' : '種別を選ぶ…', '');
    if (!S.typeSel) { head.disabled = true; head.selected = true; sel.add(head); }
    const normal = T.order.filter((ty) => !ex.has(ty)), express = T.order.filter((ty) => ex.has(ty));
    const add = (parent, ty) => {
      const o = new Option(typeShort(T, ty), ty);
      o.selected = S.typeSel === ty;
      parent.appendChild(o);
    };
    for (const ty of normal) add(sel, ty);
    if (express.length) {
      const g = document.createElement('optgroup');
      g.label = '特急など';
      for (const ty of express) add(g, ty);
      sel.appendChild(g);
    }
    sel.onchange = () => sel.value && pick(sel.value);
    box.appendChild(sel);
  } else {
    for (const ty of T.order) {
      const b = document.createElement('button');
      b.textContent = typeShort(T, ty);
      if (S.typeSel === ty) b.classList.add('on');
      b.onclick = () => pick(ty);
      box.appendChild(b);
    }
  }
  const ed = document.createElement('button');
  ed.textContent = '✎';
  ed.title = '種別と停車駅を編集';
  ed.onclick = () => openTypeEditor();
  box.appendChild(ed);
}

function renderAlts(P) {
  const box = $('lineAlts');
  const want = S.alts.map((li) => `${li}:${li === S.pinnedLine}`).join(',');
  if (box.dataset.k === want) return;
  box.dataset.k = want;
  box.innerHTML = '';
  for (const li of S.alts) {
    const b = document.createElement('button');
    b.textContent = lineShow(li);
    if (li === S.pinnedLine || (S.pinnedLine == null && P && P.line === li)) b.classList.add('on');
    b.onclick = () => { S.pinnedLine = li; S.pinnedSeen = now(); box.dataset.k = ''; };
    box.appendChild(b);
  }
}

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function setupCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawChart(t) {
  const sec = settings.histSec;
  $('histLabel').textContent = `過去 ${sec} 秒`;
  const { ctx, w, h } = setupCanvas($('chart'));
  const L = 34, R = 6, T = 6, B = 18;
  const pts = S.hist.filter((p) => p.t >= t - sec * 1000);
  const vmax = Math.max(40, Math.ceil(Math.max(0, ...pts.map((p) => p.v * 3.6)) * 1.1 / 20) * 20);
  const X = (tt) => L + (w - L - R) * (1 - (t - tt) / (sec * 1000));
  const Y = (kmh) => T + (h - T - B) * (1 - kmh / vmax);
  ctx.font = '11px system-ui'; ctx.fillStyle = '#8b97a3'; ctx.strokeStyle = '#2a323a'; ctx.lineWidth = 1;
  const step = vmax <= 80 ? 20 : vmax <= 200 ? 40 : 100;
  for (let k = 0; k <= vmax; k += step) {
    ctx.beginPath(); ctx.moveTo(L, Y(k)); ctx.lineTo(w - R, Y(k)); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(k, L - 4, Y(k) + 4);
  }
  ctx.textAlign = 'center';
  for (const frac of [0, 0.5, 1]) {
    const lab = frac === 1 ? '現在' : `-${Math.round(sec * (1 - frac))}s`;
    ctx.textAlign = frac === 1 ? 'right' : 'center';   // 右端の「現在」は欠けないように内側へ
    ctx.fillText(lab, L + (w - L - R) * frac, h - 4);
  }
  // 測位ごとの速度 (細く薄く)
  ctx.lineWidth = 1.2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (b.t - a.t > 30000) continue;   // 長い空白はつながない
    ctx.strokeStyle = b.est ? 'rgba(255,183,77,0.6)' : 'rgba(79,195,247,0.45)';
    ctx.setLineDash(b.est ? [4, 3] : []);
    ctx.beginPath(); ctx.moveTo(X(a.t), Y(a.v * 3.6)); ctx.lineTo(X(b.t), Y(b.v * 3.6)); ctx.stroke();
  }
  ctx.setLineDash([]);
  // なめらかな速度 (太く)
  const sm = smoothHist(pts);
  ctx.lineWidth = 2.5; ctx.lineJoin = 'round';
  for (let i = 1; i < sm.length; i++) {
    const a = sm[i - 1], b = sm[i];
    if (b.t - a.t > 30000) continue;
    ctx.strokeStyle = b.est ? '#ffb74d' : '#e8edf2';
    ctx.beginPath(); ctx.moveTo(X(a.t), Y(a.v * 3.6)); ctx.lineTo(X(b.t), Y(b.v * 3.6)); ctx.stroke();
  }
}

/** 速度履歴を前後 SMOOTH_HALF_S 秒のガウス重みで平均する。
 *  後ろ側のデータがそろった点だけを返すので、最新から SMOOTH_HALF_S 秒遅れる */
function smoothHist(pts) {
  const H = SMOOTH_HALF_S * 1000, sig = H / 2;
  const out = [];
  if (!pts.length) return out;
  const tEnd = pts[pts.length - 1].t;
  let lo = 0;
  for (let i = 0; i < pts.length; i++) {
    const ti = pts[i].t;
    if (ti > tEnd - H) break;
    while (pts[lo].t < ti - H) lo++;
    let sw = 0, sv = 0;
    for (let j = lo; j < pts.length && pts[j].t <= ti + H; j++) {
      const w = Math.exp(-0.5 * ((pts[j].t - ti) / sig) ** 2);
      sw += w; sv += w * pts[j].v;
    }
    out.push({ t: ti, v: sv / sw, est: pts[i].est });
  }
  return out;
}

/** 進行方向を右にした直線の路線図 (駅・トンネル・現在位置) */
function drawStrip(ahead, aheadAll) {
  const { ctx, w, h } = setupCanvas($('strip'));
  const P = PATHS[S.pi];
  if (!P || S.dir === 0) {
    ctx.fillStyle = '#8b97a3'; ctx.font = '13px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('路線と進行方向が決まると表示します', w / 2, h / 2);
    return;
  }
  const span = Math.min(60000, Math.max(2000, ahead.length ? ahead[Math.min(2, ahead.length - 1)].dist * 1.1 : 3000));
  const behind = span * 0.18;
  const pad = 14, y = 40;
  const X = (s) => pad + (w - 2 * pad) * (((s - S.s) * S.dir + behind) / (span + behind));
  const inView = (s) => { const d = (s - S.s) * S.dir; return d >= -behind && d <= span; };
  ctx.strokeStyle = '#5b6875'; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(w - pad, y); ctx.stroke();
  // トンネル
  ctx.strokeStyle = '#a1887f'; ctx.lineWidth = 10;
  for (const tn of P.tn) {
    const xa = X(tn.a), xb = X(tn.b);
    const x0 = Math.max(pad, Math.min(xa, xb)), x1 = Math.min(w - pad, Math.max(xa, xb));
    if (x1 > x0) { ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke(); }
  }
  // 駅
  ctx.font = '11px system-ui'; ctx.textAlign = 'center';
  let lastX = -1e9, row = 0;
  // 後ろと今いる駅はこのパスから、前方は次駅の一覧 (つながる先のパスや運転系統の駅も含む) から描く。
  // このパスの駅だけだと、パスの切れ目の手前で、その先の駅が出なかった
  const here = S.stopSt && S.stopSt.pi === S.pi ? S.stopSt.n : null;
  const items = P.st.filter((st) => inView(st.s) && ((st.s - S.s) * S.dir <= 0 || st.n === here))
    .map((st) => ({ n: st.n, x: X(st.s), stop: stopsAt(st.n) }));
  const names = new Set(items.map((it) => it.n));
  for (const a of aheadAll || []) {
    if (a.dist > span || names.has(a.n)) continue;
    names.add(a.n);
    items.push({ n: a.n, x: pad + (w - 2 * pad) * ((a.dist + behind) / (span + behind)), stop: a.stop });
  }
  items.sort((a, b) => a.x - b.x);
  for (const { n, x, stop } of items) {
    ctx.beginPath(); ctx.arc(x, y, stop ? 5 : 3.5, 0, Math.PI * 2);
    if (stop) { ctx.fillStyle = '#e8edf2'; ctx.fill(); }
    else { ctx.fillStyle = '#101418'; ctx.fill(); ctx.strokeStyle = '#8b97a3'; ctx.lineWidth = 1.5; ctx.stroke(); }
    row = x - lastX < 70 ? 1 - row : 0;
    lastX = x;
    ctx.fillStyle = stop ? '#e8edf2' : '#6b7680';   // 通過駅は暗く
    ctx.fillText(n, x, row ? y + 36 : y + 22);
  }
  // 現在位置
  const cx = X(S.s);
  ctx.fillStyle = S.est ? '#ffb74d' : '#4fc3f7';
  ctx.beginPath(); ctx.moveTo(cx - 7, y - 20); ctx.lineTo(cx + 7, y - 20); ctx.lineTo(cx, y - 8); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#8b97a3'; ctx.textAlign = 'right';
  ctx.fillText(`→ ${fmtDist(span)} 先まで`, w - pad, 12);
}

// ------------------------------------------------------------ 位置の取得
let watchId = null, simTimer = null, wakeLock = null;

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) { console.warn('wake lock', e); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { S.hiddenAt = now(); return; }
  if (!S.running) return;
  if (!NATIVE) {
    requestWakeLock();
    if (!SIM && S.hiddenAt && now() - S.hiddenAt > BG_GAP_MS) resetAfterGap();
  }
  render();
});

let nativeSubs = [];
async function startNative() {
  // addListener は Capacitor の版や呼び方によって、Promise を返すときと登録結果をそのまま返すときがある
  const sub = (ev, fn) => Promise.resolve(TrainLocation.addListener(ev, fn)).then((h) => nativeSubs.push(h));
  try {
    await sub('location', (l) => atTime(l.time, () => onFix({
      lat: l.lat, lon: l.lon, accuracy: l.accuracy, speed: l.speed, heading: l.heading,
    })));
    // 裏ではタイマーが間引かれるので、サービスからの 1 秒ごとの合図で推定と通知を進める
    await sub('tick', (k) => atTime(k && k.t, () => { tick(); if (!lateT && !catchingUp()) updateNotification(now()); }));
    // 加速度の 1 秒ごとの要約 (記録と、歩いているかの判定)。時刻は 1 秒の始まりなので、いつも 1.5 秒ほど後に届く
    await sub('motion', (m) => atTime(m.t + 1500, () => onMotion(m)));
    // 裏にいる間は描画しない。裏に回るときは、いつ終わらされてもよいようにログを書き出す
    await sub('background', (b) => { S.background = b.on; if (b.on) logFlush(); else render(); });
    await TrainLocation.start();
  } catch (e) {
    stop();
    $('status').textContent = '位置情報を開始できません: ' + (e.message || e);
  }
}

function start() {
  S.running = true; S.startedAt = Date.now();
  S.lastFixAt = 0; S.lastSeenAt = 0;   // 前回の測位を引きずらず「測位待ち」から始める
  S.stopOffs = [];                     // 止まる位置のずれは乗る車両で変わるので乗車ごと
  S.stopLines = null; S.stopLinesAt = 0; S.frozenAt = 0; S.arrivedAt = 0; S.arrivedOff = false; S.walkAnchor = null; S.fastSince = 0; S.walking = false; S.steps = []; S.vib = []; S.vibMove = false; S.vibRun = null;
  S.tunRun = null; S.coarse = null; S.coarsePos = null; S.skyN = 0;
  S.typeLine = null;                   // 種別は乗車ごとに判定し直す (前の乗車の種別を別の路線へ引き継がない)
  $('startBtn').textContent = '停止';
  logStart();
  if (SIM) { requestWakeLock(); startSim(SIM); return; }
  if (NATIVE) { startNative(); return; }
  requestWakeLock();
  if (!('geolocation' in navigator)) { alert('この端末では位置情報が使えません'); return; }
  watchId = navigator.geolocation.watchPosition(
    (pos) => onFix({
      lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy,
      speed: pos.coords.speed, heading: pos.coords.heading,
    }),
    (err) => { $('status').textContent = '位置情報エラー: ' + err.message; },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
  );
}

function stop() {
  if (S.running) logEvent('stop', '', '');
  logFlush();
  LOG.sess = 0;
  S.running = false;
  S.stopOv.clear();   // 停車駅の手の指定はこの乗車だけ
  $('startBtn').textContent = '開始';
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  clearInterval(simTimer);
  if (NATIVE) {
    for (const h of nativeSubs) h.remove();
    nativeSubs = [];
    TrainLocation.stop().catch(() => {});
  }
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

/** 模擬走行: ?sim=路線名の一部 [&x=早回し倍率] [&v=最高速度km/h] [&n=位置の誤差m] [&t=種別] [&r=1 逆向き]
 *  各駅に停車し、トンネル内では GPS を出さない (推定の動作確認用) */
function startSim(q) {
  let best = null;
  PATHS.forEach((P, pi) => {
    const nm = lineLabel(P.line);
    if ((nm.includes(q) || showLabel(nm).includes(q)) && P.st.length >= 2 && (!best || P.len > PATHS[best].len)) best = pi;
  });
  if (best == null) { alert(`模擬走行: 「${q}」を含む路線が見つかりません`); return; }
  const P = PATHS[best];
  const vmax = (Number(params.get('v')) || (lineLabel(P.line).includes('新幹線') ? 270 : 100)) / 3.6;
  const SIM_NOISE = Number(params.get('n')) || 4;   // 位置の誤差 [m]
  // t=種別名 で、その種別の停車駅だけに止まる (種別の自動判定の確認用)
  const T = TYPES[lineLabel(P.line)], ty = params.get('t');
  // r=1 でパスを逆向きに走る。sim.s は走る向きの距離で、パス上の位置は pos(sim.s)
  const rev = params.get('r') === '1';
  const pos = (u) => (rev ? P.len - u : u);
  const stops = (T && T.types[ty] ? P.st.filter((st) => typeStops(T, ty, st.n)) : P.st)
    .map((st) => ({ ...st, s: pos(st.s) })).sort((a, b) => a.s - b.s);
  const sim = { s: stops[0].s, v: 0, dwell: 15, idx: 1 };
  const dt = 1;   // 模擬時間で 1 秒ごと
  simTimer = setInterval(() => {
    const target = stops[sim.idx];
    if (!target) { stop(); return; }
    if (sim.dwell > 0) { sim.dwell -= dt; }
    else {
      const D = target.s - sim.s;
      if (sim.v * sim.v / (2 * DECEL) >= D - sim.v * dt) sim.v = Math.max(0.5, sim.v - DECEL * dt);
      else sim.v = Math.min(vmax, sim.v + 0.8 * dt);
      sim.s += sim.v * dt;
      if (sim.s >= target.s) { sim.s = target.s; sim.v = 0; sim.dwell = 20; sim.idx++; }
    }
    const ps = pos(sim.s);
    const inTunnel = P.tn.some((tn) => ps >= tn.a && ps <= tn.b);
    if (inTunnel) return;
    // 屋根のある駅を模す: 停車中は GPS がほぼ入らず、たまに精度の悪い測位がでたらめな速度で届く
    if (SIM_NOISE > 4 && sim.dwell > 0) {
      sim.bad = (sim.bad || 0) + 1;
      if (sim.bad % 8) return;
      const q = pointAt(P, ps);
      onFix({ lat: q.lat + 30 / R_LAT, lon: q.lon, accuracy: 45, speed: Math.random() * 17, heading: null });
      return;
    }
    const p = pointAt(P, ps);
    const p2 = pointAt(P, Math.max(0, Math.min(P.len, pos(sim.s + 5))));
    const cl = Math.cos(p.lat * Math.PI / 180);
    const heading = (Math.atan2((p2.lon - p.lon) * cl * R_LON, (p2.lat - p.lat) * R_LAT) * 180 / Math.PI + 360) % 360;
    const noise = () => (Math.random() - 0.5) * 2 * SIM_NOISE / R_LAT;
    const spike = SIM_NOISE > 4 && Math.random() < 0.05 ? Math.random() * 15 : 0;   // 時々出る速度の外れ値
    if (SIM_NOISE > 4 && !sim.drop && Math.random() < 0.02) sim.drop = 2 + Math.floor(Math.random() * 4);
    const drop = sim.drop > 0 && sim.drop--;   // 走行中に数秒間 0 を返す
    onFix({
      lat: p.lat + noise(), lon: p.lon + noise(), accuracy: SIM_NOISE * 1.5 + Math.random() * 6,
      speed: drop ? 0 : Math.max(0, sim.v + (Math.random() - 0.5) * 0.5 + spike), heading: sim.v > 1 ? heading : null,
    });
  }, 1000 / SIM_X);
}

// ------------------------------------------------------------ 設定画面
function openSettings() {
  $('setLog').checked = settings.logOn;
  logListSessions();
  $('setHist').value = settings.histSec;
  for (const k of TN_KEYS) $('set_' + k).checked = settings[k];
  $('settings').showModal();
}
$('settings').addEventListener('close', () => {
  if ($('settings').returnValue !== 'save') return;
  const h = Math.round(Number($('setHist').value));
  settings.histSec = Math.min(1800, Math.max(30, Number.isFinite(h) ? h : DEFAULTS.histSec));
  for (const k of TN_KEYS) settings[k] = $('set_' + k).checked;
  const logWas = settings.logOn;
  settings.logOn = $('setLog').checked;
  saveSettings();
  if (S.running && settings.logOn && !logWas) logStart();
  if (!settings.logOn && logWas) { logFlush(); LOG.sess = 0; }
  render();
});

// ------------------------------------------------------------ 走行ログ
// 予想や判定の改善用に、測位ごと (推定中は 1 秒ごと) の生データと判定結果、到着・通過などの出来事を
// IndexedDB に記録し、CSV で書き出す。「開始」〜「停止」を 1 つの記録 (セッション) にする
const LOG = { db: null, buf: [], sess: 0 };
const LOG_COLS = ['time', 't', 'kind', 'lat', 'lon', 'acc', 'v_raw_kmh', 'heading', 'v_kmh', 'est', 'line', 's', 'dir',
  'next', 'next_dist', 'eta', 'type', 'here', 'note',
  // 加速度の 1 秒ごとの要約 (kind = motion の行だけ。Android アプリのみ)。端末の座標系 [m/s^2]:
  // 平均 (重力込み)、各軸と大きさの標準偏差、重力の平均、歩数のような山の数、サンプル数
  'm_ax', 'm_ay', 'm_az', 'm_sx', 'm_sy', 'm_sz', 'm_sm', 'm_gx', 'm_gy', 'm_gz', 'm_pk', 'm_n'];

/** 加速度の 1 秒分の要約を記録する (t はその 1 秒の始まり。状態は受け取った時点のもの) */
function logMotion(m) {
  if (!LOG.sess || !m || !m.n) return;
  const num = (x) => (x == null || !Number.isFinite(x) ? '' : +x.toFixed(3));
  logRow({ t: m.t, k: 'motion', ...logState(now()),
    m_ax: num(m.ax), m_ay: num(m.ay), m_az: num(m.az), m_sx: num(m.sx), m_sy: num(m.sy), m_sz: num(m.sz), m_sm: num(m.sm),
    m_gx: num(m.gx), m_gy: num(m.gy), m_gz: num(m.gz), m_pk: m.pk, m_n: m.n });
}

function logDb() {
  if (LOG.db) return Promise.resolve(LOG.db);
  return new Promise((res, rej) => {
    const r = indexedDB.open('tm-log', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('rows', { autoIncrement: true }).createIndex('sess', 'sess');
    r.onsuccess = () => { LOG.db = r.result; res(LOG.db); };
    r.onerror = () => rej(r.error);
  });
}
const txDone = (tx) => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); });
const reqDone = (rq) => new Promise((res, rej) => { rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });

function logSessions() {
  try { return JSON.parse(localStorage.getItem('tm-log-sess') || '[]'); } catch { return []; }
}
function logStart() {
  if (!settings.logOn) return;
  LOG.sess = Date.now();
  const list = logSessions();
  list.push({ sess: LOG.sess, sim: SIM || '' });
  try { localStorage.setItem('tm-log-sess', JSON.stringify(list)); } catch { /* 記録自体は続ける */ }
  logEvent('start', '', SIM ? `模擬走行 ${SIM}` : NATIVE ? 'アプリ' : 'ブラウザ');
}
function logRow(row) {
  if (!settings.logOn || !LOG.sess) return;
  row.sess = LOG.sess;
  LOG.buf.push(row);
  if (LOG.buf.length >= 60) logFlush();
}
async function logFlush() {
  if (!LOG.buf.length) return;
  const rows = LOG.buf;
  LOG.buf = [];
  try {
    const db = await logDb();
    const tx = db.transaction('rows', 'readwrite');
    for (const r of rows) tx.objectStore('rows').add(r);
    await txDone(tx);
  } catch (e) { console.warn('log', e); }
}
setInterval(logFlush, 5000);
document.addEventListener('visibilitychange', () => { if (document.hidden) logFlush(); });

/** その時点の判定結果 (路線・位置・次駅・到着予想・種別) */
function logState(t) {
  const P = PATHS[S.pi];
  const st = { v_kmh: +(S.speed * 3.6).toFixed(1), est: S.est ? 1 : 0 };
  if (!P) return st;
  st.line = lineLabel(P.line); st.s = Math.round(S.s); st.dir = S.dir;
  const nx = stationsAhead(1)[0];
  if (nx) {
    st.next = nx.n; st.next_dist = Math.round(nx.dist);
    const e = nextEtaSec(nx, t);
    if (e != null && !isStopped()) st.eta = t + e * 1000;
  }
  const T = lineTypes();
  if (T) st.type = (S.typeSel ? S.typeSel + '(手動)' : S.typeCands.join('/'));
  const here = stationHere();
  if (here) st.here = here.n;
  return st;
}
function logFix(t, fix, note) {
  if (!LOG.sess) return;
  const num = (x, k) => (x == null || Number.isNaN(x) ? '' : +x.toFixed(k));
  logRow({ t, k: 'fix', lat: +fix.lat.toFixed(6), lon: +fix.lon.toFixed(6), acc: num(fix.accuracy, 1),
    v_raw_kmh: num(fix.speed == null ? null : fix.speed * 3.6, 1), heading: num(fix.heading, 0),
    ...logState(t), note });
}
function logEvent(ev, n, note) {
  if (!LOG.sess) return;
  logRow({ t: now(), k: ev, ...logState(now()), here: n || stationHere()?.n || '', note });
}

async function logListSessions() {
  const sel = $('logSess');
  const list = logSessions().sort((a, b) => b.sess - a.sess);
  let counts = [];
  try {
    const db = await logDb();
    const idx = db.transaction('rows').objectStore('rows').index('sess');
    counts = await Promise.all(list.map((x) => reqDone(idx.count(IDBKeyRange.only(x.sess)))));
  } catch (e) { console.warn('log', e); }
  sel.innerHTML = list.map((x, i) => `<option value="${x.sess}">${fmtDateTime(x.sess)}${x.sim ? ' 模擬' : ''}（${counts[i] ?? '?'} 行）</option>`).join('')
    || '<option value="">記録はありません</option>';
}
const fmtDateTime = (ms) => new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function logExport(sess) {
  await logFlush();
  const db = await logDb();
  const rows = await reqDone(db.transaction('rows').objectStore('rows').index('sess').getAll(IDBKeyRange.only(sess)));
  const cell = (v) => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const iso = (ms) => { const d = new Date(ms); return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().replace('Z', '').replace('T', ' '); };
  const lines = rows.map((r) => LOG_COLS.map((c) => cell(c === 'time' ? iso(r.t) : c === 'kind' ? r.k : c === 'eta' && r.eta ? iso(r.eta) : r[c])).join(','));
  const text = '\ufeff' + LOG_COLS.join(',') + '\n' + lines.join('\n') + '\n';   // BOM 付き (Excel で文字化けしないように)
  const d = new Date(sess), pad = (x) => String(x).padStart(2, '0');
  const name = `train-meter-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.csv`;
  if (NATIVE && TrainLocation.shareFile) { await TrainLocation.shareFile({ name, text }); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
async function logDelete(sess) {
  await logFlush();
  const db = await logDb();
  const tx = db.transaction('rows', 'readwrite');
  if (sess == null) tx.objectStore('rows').clear();
  else {
    const cur = tx.objectStore('rows').index('sess').openKeyCursor(IDBKeyRange.only(sess));
    cur.onsuccess = () => { const c = cur.result; if (c) { tx.objectStore('rows').delete(c.primaryKey); c.continue(); } };
  }
  await txDone(tx);
  const list = sess == null ? [] : logSessions().filter((x) => x.sess !== sess);
  localStorage.setItem('tm-log-sess', JSON.stringify(list));
  logListSessions();
}
$('logExport').onclick = () => {
  const v = Number($('logSess').value);
  if (v) logExport(v).catch((e) => alert('書き出せませんでした: ' + (e.message || e)));
};
$('logDel').onclick = () => {
  const v = Number($('logSess').value);
  if (v && confirm(`${fmtDateTime(v)} の記録を削除しますか？`)) logDelete(v);
};
$('logDelAll').onclick = () => { if (confirm('走行ログをすべて削除しますか？')) logDelete(null); };

// ------------------------------------------------------------ 種別と停車駅の編集
// 路線を選び、種別を追加・名前変更・削除し、縦の路線図で駅をタップして停車/通過を切り替える
const TED = { line: null, work: {}, sel: null };

/** 路線の駅の並び。パスが分かれている路線 (江ノ島線の藤沢〜片瀬江ノ島など) は、
 *  長いパスから順に、近い方の端へ向きをそろえてつなぐ */
const lineStCache = new Map();
function lineStations(label) {
  if (lineStCache.has(label)) return lineStCache.get(label);
  const li = LINES.findIndex((l) => `${l.c} ${l.n}` === label);
  const ps = PATHS.filter((P) => P.line === li).sort((a, b) => b.len - a.len);
  let out = [];   // [{n, lat, lon}]
  const dist = (a, b) => Math.hypot((a.lon - b.lon) * R_LON * Math.cos(a.lat * Math.PI / 180), (a.lat - b.lat) * R_LAT);
  for (const P of ps) {
    const add = P.st.filter((st) => !out.some((o) => o.n === st.n)).map((st) => ({ n: st.n, ...pointAt(P, st.s) }));
    if (!add.length) continue;
    if (!out.length) { out = add; continue; }
    const f = add[0], l = add[add.length - 1], F = out[0], L = out[out.length - 1];
    const opts = [[dist(L, f), 'end'], [dist(L, l), 'endRev'], [dist(F, l), 'start'], [dist(F, f), 'startRev']];
    const how = opts.sort((x, y) => x[0] - y[0])[0][1];
    if (how === 'end') out = out.concat(add);
    else if (how === 'endRev') out = out.concat(add.reverse());
    else if (how === 'start') out = add.concat(out);
    else out = add.reverse().concat(out);
  }
  const names = out.map((o) => o.n);
  lineStCache.set(label, names);
  return names;
}

/** 編集用の作業コピー (停車駅は必ず配列にする) */
function tedData(label) {
  if (!TED.work[label]) {
    const src = TYPES[label] || { order: [], types: {} };
    const all = lineStations(label);
    const types = {};
    for (const ty of src.order || []) types[ty] = src.types[ty] === 'all' ? [...all] : [...(src.types[ty] || [])];
    TED.work[label] = { order: [...(src.order || [])], short: { ...(src.short || {}) }, types, dirty: false };
  }
  return TED.work[label];
}

function openTypeEditor() {
  TED.work = {};
  const P = PATHS[S.pi];
  TED.line = P ? lineLabel(P.line) : TED.line;
  TED.sel = null;
  $('tedFilter').value = '';
  tedLineOptions();
  tedRender();
  $('typeEd').showModal();
}

function tedLineOptions() {
  const q = $('tedFilter').value.trim();
  const labels = [...new Set(PATHS.filter((P) => P.st.length >= 2).map((P) => lineLabel(P.line)))]
    .filter((l) => !q || l.includes(q) || showLabel(l).includes(q) || l === TED.line)
    .sort((a, b) => showLabel(a).localeCompare(showLabel(b), 'ja'));
  if (!TED.line && labels.length) TED.line = labels[0];
  $('tedLine').innerHTML = labels.map((l) =>
    `<option value="${esc(l)}"${l === TED.line ? ' selected' : ''}>${TYPES[l] && TYPES[l].order && TYPES[l].order.length ? '★ ' : ''}${esc(showLabel(l))}</option>`).join('');
}

function tedRender() {
  if (!TED.line) return;
  const D = tedData(TED.line);
  if (!D.order.includes(TED.sel)) TED.sel = D.order[0] || null;
  // 種別のボタン
  const box = $('tedTypes');
  box.innerHTML = '';
  for (const ty of D.order) {
    const b = document.createElement('button');
    b.textContent = ty;
    if (ty === TED.sel) b.classList.add('on');
    b.onclick = () => { TED.sel = ty; tedRender(); };
    box.appendChild(b);
  }
  const add = document.createElement('button');
  add.textContent = '＋ 追加';
  add.onclick = () => {
    let k = D.order.length + 1, name;
    do name = `種別${k++}`; while (D.order.includes(name));
    D.order.push(name); D.types[name] = lineStations(TED.line); D.dirty = true;
    TED.sel = name; tedRender();
    $('tedName').focus(); $('tedName').select();
  };
  box.appendChild(add);
  // 選んだ種別の名前・操作
  const has = !!TED.sel;
  $('tedEditRow').classList.toggle('hide', !has);
  $('tedName').value = has ? TED.sel : '';
  $('tedUp').disabled = !has || D.order.indexOf(TED.sel) === 0;
  // 縦の路線図
  const stops = has ? new Set(D.types[TED.sel]) : null;
  const sts = lineStations(TED.line);
  $('tedHint').textContent = has ? `駅をタップで 停車 ⇔ 通過（停車 ${sts.filter((n) => stops.has(n)).length} / ${sts.length} 駅）`
    : '「＋ 追加」で種別を作ってください';
  $('tedStations').innerHTML = sts.map((n, i) => {
    const on = has && stops.has(n);
    return `<li data-i="${i}" class="${has ? (on ? 'stop' : 'pass') : 'none'}"><span class="dot"></span><span class="nm">${esc(n)}</span>` +
      `<span class="tag">${has ? (on ? '停車' : '通過') : ''}</span></li>`;
  }).join('');
  $('tedReset').disabled = !USER_TYPES[TED.line] && !D.dirty;
}

$('tedStations').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li || !TED.sel) return;
  const D = tedData(TED.line);
  const n = lineStations(TED.line)[Number(li.dataset.i)];
  const arr = D.types[TED.sel];
  const k = arr.indexOf(n);
  if (k >= 0) arr.splice(k, 1); else arr.push(n);
  D.dirty = true;
  tedRender();
});
$('tedFilter').addEventListener('input', tedLineOptions);

// ------------------------------------------------------------ この列車の停車駅 (次駅カードから)
// 同じ種別でも列車ごとに停車駅が違う (はやぶさ など) ので、この乗車だけ駅ごとに停車・通過を決められるようにする
const SED_MAX = 40;   // 一覧に出す停車駅の数
let sedList = [];
function sedRender() {
  sedList = stationsAheadAll(SED_MAX);
  const T = lineTypes(), ty = currentType(T);
  $('sedHint').textContent = !sedList.length ? '進行方向が決まると、先の駅が並びます'
    : `駅をタップで 停車 ⇔ 通過（この乗車だけ。「停止」で消える）。もとの停車駅: ${ty ? typeShort(T, ty) : T ? '種別未定 (候補のどれかが止まる駅)' : '全駅'}`;
  $('sedStations').innerHTML = sedList.map((a, i) => {
    const ov = S.stopOv.has(a.n);
    return `<li data-i="${i}" class="${a.stop ? 'stop' : 'pass'}${ov ? ' ov' : ''}"><span class="dot"></span>` +
      `<span class="nm">${esc(a.n)}</span><span class="tag">${fmtDist(a.dist)}　${a.stop ? '停車' : '通過'}${ov ? '（手）' : ''}</span></li>`;
  }).join('');
  $('sedClear').disabled = !S.stopOv.size;
}
$('nextCard').addEventListener('click', () => { sedRender(); $('stopEd').showModal(); });
$('sedStations').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  const a = sedList[Number(li.dataset.i)];
  if (!a) return;
  S.stopOv.delete(a.n);
  // 指定を外したときの停まり方 (種別どおり) と同じになるなら、手の指定は持たない
  if (stopsAt(a.n) === a.stop) S.stopOv.set(a.n, !a.stop);
  logEvent('stopOv', a.n, S.stopOv.has(a.n) ? (S.stopOv.get(a.n) ? '停車にする' : '通過にする') : '指定を外す');
  sedRender();
  render();
});
$('sedClear').onclick = () => { S.stopOv.clear(); sedRender(); render(); };
$('sedClose').onclick = () => $('stopEd').close();
$('tedLine').addEventListener('change', () => { TED.line = $('tedLine').value; TED.sel = null; tedRender(); });
$('tedName').addEventListener('change', () => {
  const D = tedData(TED.line);
  const nm = $('tedName').value.trim();
  if (!nm || nm === TED.sel || D.order.includes(nm)) { $('tedName').value = TED.sel; return; }
  D.order[D.order.indexOf(TED.sel)] = nm;
  D.types[nm] = D.types[TED.sel]; delete D.types[TED.sel];
  if (D.short[TED.sel]) { D.short[nm] = D.short[TED.sel]; delete D.short[TED.sel]; }
  TED.sel = nm; D.dirty = true; tedRender();
});
$('tedUp').onclick = () => {
  const D = tedData(TED.line), i = D.order.indexOf(TED.sel);
  if (i > 0) { [D.order[i - 1], D.order[i]] = [D.order[i], D.order[i - 1]]; D.dirty = true; tedRender(); }
};
$('tedDel').onclick = () => {
  if (!confirm(`「${TED.sel}」を削除しますか？`)) return;
  const D = tedData(TED.line);
  D.order = D.order.filter((t) => t !== TED.sel); delete D.types[TED.sel];
  TED.sel = null; D.dirty = true; tedRender();
};
$('tedAll').onclick = () => { const D = tedData(TED.line); D.types[TED.sel] = lineStations(TED.line); D.dirty = true; tedRender(); };
$('tedNone').onclick = () => { const D = tedData(TED.line); D.types[TED.sel] = []; D.dirty = true; tedRender(); };
$('tedReset').onclick = () => {
  if (!confirm(`${showLabel(TED.line)} の種別をこのブラウザで編集する前の状態（初期値${BUILTIN_TYPES[TED.line] ? '' : ': 種別なし'}）に戻しますか？`)) return;
  delete USER_TYPES[TED.line]; delete TED.work[TED.line];
  saveUserTypes(); tedLineOptions(); tedRender();
};
$('tedCancel').onclick = () => $('typeEd').close();
$('tedSave').onclick = () => {
  for (const [label, D] of Object.entries(TED.work)) {
    if (!D.dirty) continue;
    const all = lineStations(label);
    const types = {};
    // 駅の並び順で保存。全駅停車なら "all"
    for (const ty of D.order) types[ty] = D.types[ty].length === all.length ? 'all' : all.filter((n) => D.types[ty].includes(n));
    const short = Object.fromEntries(Object.entries(D.short).filter(([k]) => D.order.includes(k)));
    USER_TYPES[label] = { order: D.order, ...(Object.keys(short).length ? { short } : {}), types };
  }
  saveUserTypes();
  $('typeEd').close();
  render();
};
// 書き出し・読み込み (端末の移し替えやバックアップ用)
$('tedExport').onclick = () => {
  $('tedJson').value = JSON.stringify(USER_TYPES, null, 1);
  $('tedJson').select();
  if (navigator.clipboard) navigator.clipboard.writeText($('tedJson').value).then(() => { $('tedJsonMsg').textContent = 'コピーしました'; }, () => {});
};
$('tedImport').onclick = () => {
  let js;
  try { js = JSON.parse($('tedJson').value); } catch (e) { $('tedJsonMsg').textContent = 'JSON として読めません: ' + e.message; return; }
  const ok = js && typeof js === 'object' && Object.values(js).every((v) => v && Array.isArray(v.order) && v.types &&
    v.order.every((t) => v.types[t] === 'all' || Array.isArray(v.types[t])));
  if (!ok) { $('tedJsonMsg').textContent = '形式が違います ({"会社 路線名": {"order": [...], "types": {...}}})'; return; }
  Object.assign(USER_TYPES, js);
  saveUserTypes();
  TED.work = {};
  tedLineOptions(); tedRender();
  $('tedJsonMsg').textContent = `${Object.keys(js).length} 路線を読み込みました`;
};

// ------------------------------------------------------------ 起動
$('startBtn').onclick = () => (S.running ? stop() : start());
$('settingsBtn').onclick = openSettings;
$('appVer').textContent = APP_VERSION;
$('setTypes').onclick = () => { $('settings').close(); openTypeEditor(); };

(async () => {
  try {
    await loadData();
    $('loading').classList.add('hide');
  } catch (e) {
    $('loading').textContent = '読み込み失敗: ' + e.message;
    return;
  }
  setInterval(() => { tick(); if (!document.hidden && !S.background) render(); }, 250);
  render();
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  if ('serviceWorker' in navigator && !local) navigator.serviceWorker.register('sw.js');
})();
