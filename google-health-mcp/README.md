# google-health-mcp

Google Health API の **歩数** と **運動の記録** を読むための、自分専用のリモート MCP サーバーです。
Cloudflare Workers で動かし、claude.ai に「カスタムコネクタ」として追加して使います。
トレーニング帳 (claude.ai のアーティファクト) は、このコネクタを `Google Health` という名前で呼び出し、
開いたときに直近 14 日分の歩数と運動を取り込みます。

```
トレーニング帳 ──(claude.ai のコネクタ)──▶ このサーバー (/mcp) ──▶ Google Health API
                                            │
                                            └─ 接続時に Google へサインイン (OAuth)
```

## できること

| ツール | 中身 |
|---|---|
| `get_daily_steps` | 1 日ごとの歩数 (`dataPoints:dailyRollUp`) |
| `list_exercises` | 運動の記録: 種類、開始・終了、時間 (分, 休止を除く)、距離 (km)、カロリー、平均心拍、歩数 |
| `get_activity` | 上の二つをまとめて返す (トレーニング帳はこれを使う) |

どれも `start_date` と `end_date` (YYYY-MM-DD, 両端を含む, 90 日以内) を受け取ります。読み取り専用です。

## 仕組みと安全のための作り

- claude.ai に対しては OAuth 2.1 の認可サーバーとして振る舞います (`@cloudflare/workers-oauth-provider`)。
  動的クライアント登録・PKCE・トークン発行・更新はこのライブラリが受け持ちます。
- 接続のときに同意画面を出し、そのあと Google にサインインしてもらいます。
  受け取った Google のトークンは、ライブラリが暗号化して KV に置きます (KV だけを読んでも中身は分かりません)。
- `ALLOWED_GOOGLE_EMAILS` に入れたアカウント以外は接続できません。
- MCP のアクセストークンは Google のアクセストークン (約 1 時間) より少し早く切れるようにしてあり、
  claude.ai がトークンを更新するときに Google のトークンも取り直します。
  Google 側で許可が取り消されたり期限が切れたりすると、claude.ai に再接続を求めます。

## 準備するもの

1. **Google Health アプリ** にスマホでサインインし、**Fitbit アカウントを Google アカウントへ移行** しておく。
   これが済んでいないと、Google のサインインは通っても API が使えません (接続の途中で案内が出ます)。
2. **Cloudflare のアカウント** (無料プランで足ります) と、手元の PC の Node.js 22 以上。
3. **Google Cloud のプロジェクト** (次の手順で作ります)。

## 手順

### 1. Google Cloud で OAuth クライアントを作る

1. [Google Cloud コンソール](https://console.cloud.google.com/) でプロジェクトを作り、
   [Google Health API](https://console.developers.google.com/apis/library/health.googleapis.com) を有効にする。
2. 「Google Auth Platform」→「対象」(Audience) で、**ユーザーの種類を「外部」、公開ステータスを「テスト」** にし、
   「テストユーザー」に自分の **個人用 Google アカウント** を追加する (Google Workspace のアカウントは使えません)。
3. 「データアクセス」で次のスコープを追加する:
   `openid`、`.../auth/userinfo.email`、`https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly`
4. 「クライアント」→「クライアントを作成」で種類を **ウェブ アプリケーション** にし、
   **承認済みのリダイレクト URI** に `https://google-health-mcp.<あなたのサブドメイン>.workers.dev/callback` を入れる
   (URL は手順 2 のデプロイで分かります。先に作っておき、あとで直しても構いません)。
5. 表示された **クライアント ID** と **クライアント シークレット** を控える。

> テスト中のアプリは審査なしで使えますが、利用者は 100 人までで、Google のリフレッシュトークンに期限が付きます
> (第三者の情報では 7 日)。期限が切れると、トレーニング帳に「接続が切れました」と出るので、
> claude.ai の設定 → コネクタから接続し直してください。

### 2. Cloudflare Workers にデプロイする

```sh
cd google-health-mcp
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV     # 表示された id を wrangler.jsonc に書く
```

`wrangler.jsonc` を直す:

- `kv_namespaces[0].id` を、いま作った KV の id に
- `vars.ALLOWED_GOOGLE_EMAILS` を、自分の Google アカウントのメールアドレスに

秘密の値を登録してデプロイする:

```sh
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler deploy
```

表示された URL (`https://google-health-mcp.<サブドメイン>.workers.dev`) の `/callback` が、
手順 1-4 のリダイレクト URI と一致しているか確かめます。

### 3. claude.ai にコネクタとして追加する

1. claude.ai の **設定 → コネクタ → カスタムコネクタを追加**。
2. 名前は **`Google Health`** (トレーニング帳はこの名前で呼び出します。違う名前だと取り込めません)。
3. URL は `https://google-health-mcp.<サブドメイン>.workers.dev/mcp`。
4. 「接続」を押すと同意画面 → Google のサインイン → 「アクティビティとフィットネス」の許可、と進みます。

### 4. トレーニング帳を開く

「今日」タブの上に歩数と「Google Health: … に取り込み」が出れば完了です。初めての取り込みでは、
claude.ai がこのページに Google Health の利用を許可するか尋ねます。

- 開いたとき・画面に戻ったときに、前回から 15 分以上たっていれば直近 14 日分を取り込みます。「今すぐ取り込む」でも取り込めます。
- 歩数はその日の記録に入り、「グラフ」タブに推移が出ます。
- ランニング・ウォーキング・踏み台昇降 (Google Health の `RUNNING`、`WALKING`、`STEP_TRAINING` など) は、
  登録してある有酸素種目のセット (距離・時間) として記録されます。一度入れたものは、記録を消しても入れ直しません。
- それ以外の運動 (筋トレなど) は「Fitbit: …」として一覧に出し、AI のメニュー作りの材料にします。

## 開発

```sh
npm test          # 日付・変換・MCP の単体テスト
npm run test:e2e  # wrangler dev で Worker を動かし、Google を偽物にして接続から更新まで通す
npm run dev       # ローカルで起動 (.dev.vars に GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET を書く)
```

API の形は Google の公開定義 (`https://health.googleapis.com/$discovery/rest?version=v4`) に合わせています。
実際の Google Health API にはまだつないで確かめていません。最初の接続で問題があれば、
`npx wrangler tail` でログを見てください。
