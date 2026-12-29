# 複数口座（Account）対応 設計・実装方針

> ステータス: 設計確定（v3.1: Codex + Claude 最終収束レビュー反映済み・実装準備完了）

## 1. 背景と目的

2027年1月から「こどもNISA」（18歳未満対象のつみたて投資枠拡大：年間投資枠 60万円・つみたて投資枠のみ・非課税保有限度額 600万円・18歳に達した年に成人NISAへ自動移行）が始まる。

これまで InvestLogix では、親の口座分と子供（1人分）の口座分を `transactions.account_type = 'ジュニアNISA'` という預かり区分だけで暗黙に区別していた。しかし2027年からは **自分＋子供2人の計3口座** でそれぞれ新NISAを運用することになり、現行モデルのままでは以下が破綻する：

1. **預かり区分だけでは名義が分離できない**：親も子供2人も同じ「NISA(つみたて投資枠)」を使うため、誰の取引・保有・配当か判別不能になる。
2. **NISA年間投資枠ゲージの破綻**：現行の [nisa-limit-gauge.tsx](../src/web/src/components/dashboard/nisa-limit-gauge.tsx) は全取引を合算して 240万 / 120万 の1本ゲージに突っ込む構造であり、複数人・異なる上限ルール（成人 vs こども）を表現できない。また、現行は受渡日を捨てて約定日で集計しているため、12月末約定・翌年1月受渡で年がズレる。
3. **単元株（100株）判定のハードコード破綻**：現行の [holding-lot.ts](../src/web/src/lib/holding-lot.ts) は `ジュニアNISA` と `その他` を文字列ハードコードで分けて100株判定しているが、3口座になると成立しない。
4. **CSVインポートの重複誤判定**：兄弟で同日・同銘柄・同額の積立買付を行うと、現行の [csv_import_service.py](../src/api/stock/services/csv_import_service.py) の重複キーが完全一致し、2人目の取引が既存と誤認されてスキップされる（さらに `set` 比較のため同口座・同日・同額の2回約定も潰れる）。
5. **売却数量・平均取得単価の混在**：親と子で同一銘柄を重複保有しているうえ、同一口座内でも預かり区分（ジュニアNISAと新NISA等）で取得単価が混ざり、売却判定・実現損益が不正確になる。

---

## 2. 前提条件と設計原則

### プロジェクト方針（[AGENTS.md](../AGENTS.md) より）
- **設計の質は 1,000 人規模を意識、運用コストと手段は 1 人規模に合わせる**
- **YAGNI・KISS・DRY** を徹底し、場当たり的対応や後方互換シムは設けない
- サイクロマチック複雑度を増やさないシンプルな設計を優先

### オーナーの実運用前提
- 利用者は本人のみ（1ユーザー配下で家族3口座を管理）
- 対象口座：自分（成人NISA）＋子供2人（こどもNISA）の計3口座（配偶者・他社証券の追加予定は当面なし）
- 既存の子供分データは `ジュニアNISA` のみ（1人分。未成年特定口座等の混在なし）
- 親と子で同一銘柄の重複保有あり（配当金も同様）
- デフォルト表示は「家族全員（全口座合算）」、必要時に個別口座へ絞り込み
- 銘柄メモ（投資意図）は「銘柄ごとに1つ共通」がユースケースに合致
- ダッシュボード上で子供それぞれの年間 NISA 枠ゲージ（60万円上限）も見たい
- **1つのPRで完結**させたい（管理機能や不要なスキーマ分割を削り、計算とデータの正しさに集中する）

---

## 3. 大まかな設計方針とアーキテクチャ判断

### 3.1 ドメイン分離：「証券口座（Account）」と「預かり区分（AccountType）」
- **証券口座（`accounts` テーブル / `account_id`）**：誰の名義の証券口座か（`自分` / `長男` / `次男`）
- **預かり区分（既存 `account_type`）**：その口座内のどの税制枠か（`特定` / `NISA(成長投資枠)` / `NISA(つみたて投資枠)` / `旧NISA` / `ジュニアNISA`）

### 3.2 抜本方針：`holdings` は `(user_id, symbol)` のまま残す

取引履歴を口座（`account_id`）単位で時系列リプレイする純関数（`position_calculator`）を導入するため、**`holdings` テーブルは既存の `(user_id, symbol)`（銘柄ごとの現在値キャッシュ＋家族合算の損益）のまま維持する**。

```text
transactions (account_id, account_type)
  └─ position_calculator（純関数：口座ごとの時系列移動平均）
       ├─ 全口座合算値 ──→ holdings (user_id, symbol) に保存（デフォルト表示・バッチ・MCP・メモがそのまま動く）
       └─ 個別口座値 × holdings.current_price + 口座別dividend
            ├─ GET /holdings?account_id=... / GET /portfolio/summary?account_id=...
            └─ 週次バッチの口座別 portfolio_history スナップショット
```

この構造により以下がすべて不要になり、1PRの複雑さとリスクが劇的に下がる：
- `holdings` の PK 変更・複合FK
- `stock_notes` テーブル新設・`note` 移行（既存の `holdings.note` がそのまま銘柄共通メモ）
- `fetch_holdings()` / `list_holdings()` の分離・ロールアップ処理
- バッチ内の投信価格重複取得対策（1銘柄1行なので自然に1回）
- `weekly_performance` の重複排除修正、MCP の破壊的変更、親売却済み・子保有中の `active_only` 問題

### 3.3 検討した代替案と採否

| 論点 | 採用案 | 不採用案と理由 |
| :--- | :--- | :--- |
| **名義の持ち方** | `users` 配下に `accounts` 追加（RLSは `user_id` のまま）。子テーブルから複合FK `(user_id, account_id)` で所有関係をDB制約で保証 | **別 `users` 案**：Cloudflare Access が `email` 認証前提で家族合算が破綻。<br>**独立FK案**：PGのFK検証はRLSを通らないため別ユーザー口座IDでのINSERTを防げない |
| **`holdings` の粒度** | 既存の `(user_id, symbol)` を維持。個別口座ビューは純関数リプレイ×現在値でオンザフライ組み立て（計3クエリ・N+1なし） | **`(account_id, symbol)` 分割案**：既定表示（家族合算）のたびにロールアップが走り、`stock_notes` 分離・バッチ破壊防止・投信価格キャッシュ・MCP影響など波及が大きい |
| **ポジション計算の更新経路** | `rebuild_position` 1関数に統一（INSERT後に時系列リプレイし、全売却の `realized_pl` と `holdings` を書き直し、数量不足なら例外ロールバック） | **売却前チェックと事後集計の分離案**：CSVで過去日付取引が後から入ると登録順依存で `realized_pl` が壊れる |
| **口座管理の手段** | `GET /api/v1/accounts/` のみ実装（固定3口座は初期作成、表示順は `account_id ASC`） | **管理画面・`POST/PATCH`・`display_order` を今回作る案**：固定3口座で増減予定がなく、18歳移行も数年先（SQL 1行で十分） |
| **運用スクリプト** | `stock/jobs/reassign_account.py` 1本に統合（既存移行＋誤取込訂正の両用、ユーザー全体再構築） | **移行用と訂正用を `src/scripts/` に2本置く案**：`Dockerfile` は `stock/` と `alembic/` しか COPY しないため `stock/jobs/` で `python -m` 実行する既存規約に揃えるべき。処理も同一なので1本で十分 |
| **NISA年間枠の基準日** | `transactions.settlement_date`（受渡日、nullable）追加。NISA枠は `COALESCE(settlement_date, transaction_date)` の年で集計 | **約定日集計のまま案**：NISA枠は受渡日基準で12月末約定・1月受渡がズレる |
| **`portfolio_history` の扱い** | `account_id`（nullable）＋ `UNIQUE NULLS NOT DISTINCT` を追加し、週次バッチで全体＋口座別スナップショットの**記録だけ先行開始**。UI表示は合算のまま（個別口座選択時は `AssetChart` に「全口座合算」バッジ表示） | **記録も後回し案**：`price_history` が21日分しか残らず過去評価額を復元できない |
| **フロントの選択状態** | Zustand（既存の依存、`account-store.ts`、`selectedAccountId: number | null`） | **URLクエリ `?account_id=` 案**：全 `<Link>` へクエリを引き継ぐコードが散らばる。リロード時はデフォルト「全口座」に戻る挙動で問題ない |

---

## 4. スコープの線引き（1PRでやるもの vs 後回しにするもの）

### 今回のPRに含めるもの（コア）
1. **DB & マイグレーション**：`accounts` 新設、`transactions` に `account_id` / `settlement_date` 追加、`dividend` に `account_id` 追加、`portfolio_history` に `account_id`（nullable）追加、複合FK＆RLS適用、Alembicマイグレーション
2. **運用ジョブ（1本）**：`stock/jobs/reassign_account.py`（ジュニアNISA移行・重複銘柄配当の手動割り当て・誤取込訂正＋ユーザー全体の時系列再構築、dry-runで総平均→移動平均の前後差分を出力）
3. **バックエンドAPI & バッチ**：
   - `GET /api/v1/accounts/`（口座一覧）と `GET /api/v1/accounts/nisa-summary?year=YYYY`（口座別NISA枠・受渡年基準）
   - `position_calculator`（口座単位の時系列移動平均）＋ `rebuild_position`（通常登録・CSV・株式分割・配当・訂正ジョブで共用）
   - `?account_id=` フィルタ対応：`/holdings`, `/transactions`, `/transactions/monthly-summary`, `/dividends`, `/dividends/monthly`, `/dividends/by-symbol`, `/portfolio/summary`
   - CSVインポート（取引・配当）の `account_id` 必須化・口座単位差分検出（`Counter` 差分で同日同額2回約定も保持）・受渡日パース
   - `portfolio_service` の過去履歴参照（`get_portfolio_history` / `get_latest_portfolio_history` / `update_and_notify` 前週比較）へ `account_id IS NULL` を明示＋週次バッチでの口座別 `portfolio_history` スナップショット記録
4. **フロントエンド**：
   - ヘッダーの口座スイッチャー（`[ 全口座 | 自分 | 長男 | 次男 ]`）
   - ダッシュボード：口座切替連動（`AssetChart` は個別口座選択時に「全口座合算」バッジ表示）、口座別 NISA 枠ゲージ（成人: 240万/120万、こども: 60万）
   - 保有状況・銘柄詳細：単元株判定（[holding-lot.ts](../src/web/src/lib/holding-lot.ts)）の口座単位化、全口座時の口座バッジ、銘柄詳細の「口座 × 預かり区分」内訳、再計算後のキャッシュ `revalidate` 修正
   - 取引・配当テーブル：「口座」列追加（既存「口座」列は「預かり区分」に改名）
   - CSVインポート：口座必須選択（未選択スタート）、プレビューの取り込み先強調バナー

### 今回見送るもの（後続PRで追加可能）
- 口座管理画面・`POST / PATCH` API・`display_order`・アーカイブ
- `portfolio_history` の口座別グラフ表示 UI（記録のみ先行）
- `yearly-summary` / `weekly-performance` への `?account_id=` 追加
- 非課税保有限度額（生涯1,800万/600万）のゲージ
- 週次 Slack 通知の口座別内訳、MCP ツールの口座フィルタ引数
- 取引履歴の口座付け替え・削除 UI（`stock/jobs/reassign_account.py` で代替）
- CSV矛盾警告ロジック（兄弟間の取り違えを防げないため不要）

---

## 5. 詳細設計・実装計画

### 5.1 データベース設計（[models.py](../src/api/stock/models.py)）

```mermaid
erDiagram
    users ||--o{ accounts : owns
    users ||--o{ holdings : holds_summary
    users ||--o{ portfolio_history : records
    accounts ||--o{ transactions : records
    accounts ||--o{ dividend : receives
    accounts |o--o{ portfolio_history : optional_snapshot
    stocks ||--o{ holdings : referenced_by
    stocks ||--o{ transactions : referenced_by
    stocks ||--o{ dividend : referenced_by

    accounts {
        int account_id PK
        int user_id FK
        varchar name
        enum nisa_type "adult | minor"
        timestamptz created_at
    }

    holdings {
        int user_id PK, FK
        varchar symbol PK, FK
        float quantity
        float average_cost
        float total_cost
        float current_price
        varchar note "unchanged"
    }

    transactions {
        int transaction_id PK
        int user_id FK
        int account_id FK
        varchar symbol FK
        timestamptz transaction_date
        date settlement_date "nullable"
        enum account_type
        float realized_pl
    }

    dividend {
        int dividend_id PK
        int user_id FK
        int account_id FK
        varchar symbol FK
        timestamptz payment_date
    }

    portfolio_history {
        int history_id PK
        int user_id FK
        int account_id FK "nullable (NULL = all)"
        timestamptz date
    }
```

#### テーブル変更点と制約
- **`accounts`（新設）**
  - `account_id` (PK), `user_id` (FK → `users.user_id`, NOT NULL), `name` (String(50), NOT NULL), `nisa_type` (Enum `"adult"`, `"minor"`, name=`"nisa_types"`, NOT NULL, default=`"adult"`), `created_at` (DateTime(tz))
  - `UniqueConstraint("user_id", "name", name="uq_accounts_user_name")`
  - `UniqueConstraint("user_id", "account_id", name="uq_accounts_user_account")`（複合FK参照先）
  - RLS ポリシー（`accounts_user_isolation`）を `ENABLE` + `FORCE` で設定
- **`transactions`（変更）**
  - `account_id` (NOT NULL) 追加＋複合FK `ForeignKeyConstraint(["user_id", "account_id"], ["accounts.user_id", "accounts.account_id"])`
  - `settlement_date` (`Date`, nullable) 追加
  - インデックス：既存 `ix_transactions_user_symbol_account_type (user_id, symbol, account_type)` を維持しつつ、`ix_transactions_user_account_date (user_id, account_id, transaction_date, transaction_id)` を追加
- **`dividend`（変更）**
  - `account_id` (NOT NULL) 追加＋複合FK `ForeignKeyConstraint(["user_id", "account_id"], ["accounts.user_id", "accounts.account_id"])`
  - インデックス：`ix_dividend_user_account_payment_date (user_id, account_id, payment_date, dividend_id)`
- **`portfolio_history`（変更）**
  - `account_id` (nullable) 追加＋複合FK `ForeignKeyConstraint(["user_id", "account_id"], ["accounts.user_id", "accounts.account_id"])`
  - 既存の `uq_user_date_portfolio (user_id, date)` を削除し、`UniqueConstraint("user_id", "account_id", "date", name="uq_portfolio_history_user_account_date", postgresql_nulls_not_distinct=True)`（PG15+）へ置換
- **`holdings` / `stock_splits`**：**変更なし**

#### Alembic マイグレーション（`down_revision = "b8c9d0e1f2a3"`）
1. `accounts` テーブルを作成（RLSは手順6で有効化）。
2. 既存全ユーザーにデフォルト口座（`name='自分'`, `nisa_type='adult'`）を1件ずつ INSERT。
3. `transactions` / `dividend` に `account_id`（一時 nullable）を追加、`transactions.settlement_date`（nullable）、`portfolio_history.account_id`（nullable）を追加。
4. `transactions` / `dividend` を一時的に `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` にして、各ユーザーのデフォルト口座IDでバックフィル後、直ちに `ALTER TABLE ... FORCE ROW LEVEL SECURITY` に戻す。
5. `transactions.account_id` / `dividend.account_id` を `NOT NULL` に変更し、複合FK（`transactions`, `dividend`, `portfolio_history`）、新インデックス、`portfolio_history` の `UNIQUE NULLS NOT DISTINCT` を付与。
6. `accounts` に `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` + `accounts_user_isolation` ポリシーを適用。

#### 統合運用ジョブ：`stock/jobs/reassign_account.py`
`python -m stock.jobs.reassign_account` として実行（[Dockerfile](../src/Dockerfile) の COPY 対象内に配置、`set_rls_user_id` 済みコンテキストで実行）。`--dry-run` デフォルト、`--apply` でコミット。

- **モード/オプション**：
  - `--user-id <id>`（必須）
  - `--create-account "<name>:<adult|minor>"`（任意・複数指定可：初期3口座作成用）
  - `--move-junior-nisa-to <account_id>`（既存移行用：`account_type = 'ジュニアNISA'` の全取引＋ジュニアNISA専用銘柄の配当を移動し、親子重複保有銘柄の配当一覧を表示）
  - `--transaction-ids 1,2,3 --to-account-id <id>` / `--dividend-ids 4,5 --to-account-id <id>`（重複銘柄配当の手動割り当て・誤取込訂正用）
- **再構築処理**：更新対象ユーザーの全銘柄について `rebuild_position` を実行し、`transactions.realized_pl` と `holdings` を最新計算（口座別移動平均）で一括再構築する。`--dry-run` では最初の違反で中断せず、移動対象件数・口座別の数量不足違反一覧・総平均→移動平均への切替による既存 `holdings.average_cost` / `realized_pl` の前後差分をまとめて出力する。なお `--move-junior-nisa-to` は初回本番移行後に削除予定。

---

### 5.2 バックエンド設計（`src/api`）

#### 1. 純粋な時系列ポジション計算：`stock/services/position_calculator.py`
- **入力**：1銘柄の取引リスト（`transaction_date ASC, transaction_id ASC`、調整済み数量・価格を優先使用）
- **処理**：口座（`account_id`）ごとの移動平均法で時系列リプレイ（DB非依存の純関数なので、違反時はDBを書き換える前に例外送出）。なお旧NISA・ジュニアNISAの非課税期間満了による特定口座への自動払出（課税口座払出）ではSBI証券CSVに移管行が出ず「旧NISAで買付 → 特定で売却」となるため、同一口座内は預かり区分を跨いで集計し、別口座間（親・子供）のみを独立管理する：
  - 買付：`qty += q`, `cost += q * p`
  - 売却：`qty + EPS < q`（`EPS = 1e-9`）なら `InsufficientHoldingQuantityError` を送出。`avg = cost / qty`, `realized_pl = (p - avg) * q`, `qty -= q`, `cost -= avg * q`。残数量 `abs(qty) < EPS` なら `qty = 0.0`, `cost = 0.0` にリセット（全売却後の再購入に過去単価を残さない）
- **出力（dataclass）**：
  - `realized_pl_by_tx_id: dict[int, float]`
  - `by_account: dict[int, PositionTotals]`（口座ごとの `quantity, total_cost, average_cost, realized_pl`）
  - `total: PositionTotals`（全口座合算の `quantity, total_cost, average_cost, realized_pl`）

#### 2. 更新経路の一本化：`holding_service.rebuild_position(db, user_id, symbol)`
- **必ず「分割調整 → ポジション再構築」の順序を保証**：先頭で `StockSplitService(db).recalculate_adjusted_values(symbol, user_id)` を実行し、分割済み銘柄へ過去日付の取引を後から登録しても調整値が欠落しないようにする。
- 該当 `(user_id, symbol)` の全 `Transaction` を取得して `position_calculator` でリプレイ。
- 売却数量不足なら `InsufficientHoldingQuantityError` を送出し、呼び出し元（単一登録はトランザクション全体、CSV一括登録は行ごとの SAVEPOINT）がロールバックされる。
- 全売却取引の `db_tx.realized_pl` を計算結果で更新。
- 全口座合算値を `Holding(user_id, symbol)` に反映（未存在なら新規作成）。配当総額と現在値・評価額・損益を再計算して `flush`。
- **バッチでの例外隔離**：`update_all_holdings_pl` で `InsufficientHoldingQuantityError` が発生した銘柄は `failed_symbols` に記録してスキップし、他銘柄の価格更新を止めない。
- **共用箇所**：
  - `TransactionService.create_transaction`（取引を INSERT → `rebuild_position` → 失敗時はロールバックして 400）
  - `StockSplitService`（分割の登録・削除・手動再計算後に `rebuild_position`）
  - `holding_service.update_all_holdings_pl` / `update_single_holding_pl`（日次・週次バッチ、再計算API）
  - `stock/jobs/reassign_account.py`（既存移行・誤取込訂正）

#### 3. 個別口座ビューの組み立て：`holding_service.list_holdings()`
- **属性の統一（`AttributeError` 防止）**：`schemas.Holding` に `market: str | None = None` を追加（`currency` は既存）し、合算経路（`Holding` ORM にも `holding.market = holding.stock.market` を付与）と個別口座経路（`schemas.Holding` 返却）で参照属性を統一する。`portfolio_service._calculate_portfolio_summary` は `holding.stock.market` ではなく `holding.market` / `holding.currency` を直接参照する。
- **`account_id is None`（デフォルト＝家族合算）**：
  - 既存の `holdings` テーブルをそのまま読む。`_get_account_holdings_by_symbol` のみ `Account` を JOIN して `(account_id, account_name, account_type, quantity)` を返す形へ拡張。
- **`account_id is not None`（個別口座）**：
  - `ensure_account_exists(db, user_id, account_id)` で所有権確認（未存在/他ユーザーは 404）。
  - 該当口座の `Transaction` 全件・`Dividend`（銘柄別純額集計）・関係銘柄の `Holding`（現在値・Stock詳細・`note` 取得用）を計3クエリで一括取得（N+1なし）。
  - 銘柄ごとに `position_calculator` を走らせ、`holding.current_price` / `current_price_usd` と口座別配当を掛け合わせてレスポンス用 `schemas.Holding`（`market`, `currency` 含む）を組み立てる（`holdings` ORM は書き換えない）。`active_only=True` は口座保有数 `quantity > 0` で絞る。

#### 4. 各サービス・ルーターの変更
- **スキーマ（[schemas.py](../src/api/stock/schemas.py)）**
  - `NisaType`: `"adult" | "minor"`、`Account`、`AccountNisaSummary`
  - `Holding` に `market: str | None = None` 追加、`AccountHolding` 拡張：`account_id`, `account_name`, `account_type`, `quantity`
  - `TransactionCreate` / `DividendCreate`：`account_id: int` 必須（`TransactionCreate` に `settlement_date: date | None = None` 追加）
  - `Transaction` / `Dividend`：`account_id: int`, `account_name: str | None = None`（`Transaction` に `settlement_date: date | None = None` 追加）
  - **CSVプレビュー・確定スキーマの整合（欠落防止）**：
    - `ParsedTransaction`・`CsvTransactionPreview` に `settlement_date: date | None = None` を追加し、[transactions.py](../src/api/stock/routes/transactions.py) のプレビュー生成と [TransactionImport.tsx](../src/web/src/routes/TransactionImport.tsx) の確定リクエスト構築で欠落させず引き回す
    - `ImportConfirmRequest` / `DividendImportConfirmRequest` はトップレベルに `account_id: int` を持ち、配列要素には `account_id` を含まない専用型 `ImportTransactionItem`（`settlement_date` 含む）/ `ImportDividendItem` を定義する（`TransactionCreate` との矛盾を解消）
- **新規 `account_service.py` / `routes/accounts.py`**
  - `GET /api/v1/accounts/`（`account_id ASC`）
  - `GET /api/v1/accounts/nisa-summary?year=YYYY`（`COALESCE(settlement_date, (transaction_date AT TIME ZONE 'Asia/Tokyo')::date)` の年で集計。上限は `adult`: 240万/120万、`minor`: 0/60万）
  - `ensure_account_exists(db, user_id, account_id)`（未存在 → `AccountNotFoundError` → 404）
- **`user_service.py`**：`create_user()` でデフォルト口座（`name="自分"`, `nisa_type="adult"`）を1件自動作成する際、`FORCE RLS` 下で管理者セッションの `app.current_user_id` と衝突しないよう、現在の `app.current_user_id` を退避 → `set_rls_user_id(db, db_user.user_id)` で新規ユーザーへ切替 → デフォルト口座 INSERT → 元の `app.current_user_id` へ復元する（`finally` で確実に復帰）
- **`transaction_service.py` / `routes/transactions.py`**
  - `create_transaction`：`ensure_account_exists` → INSERT → `rebuild_position`（数量不足時は `InsufficientHoldingQuantityError` をキャッチして 400）
  - **`confirm_csv_import`（および `confirm_dividend_csv_import`）**：1行ごとの処理ループ内を **`async with db.begin_nested():`**（SAVEPOINT）で囲み、例外時はその行だけを確実にロールバックする（数量不足の売却がセッションに残ってコミットされるのを防止。RLSの設定はトランザクション単位 `set_config(..., true)` で、SAVEPOINTまで戻しても維持される）
  - `list_transactions` / `monthly-summary` に `?account_id=` 追加（一覧には `Account.name` を JOIN、`yearly-summary` は今回対象外）。`include_unrealized_pl=True` の `TransactionWithPL` 手動 dict 生成にも `account_id`, `account_name`, `settlement_date` を必ず含める
  - `POST /transactions/import/preview`：`account_id: int = Form(...)` 必須。該当口座の既存取引のみで差分検出
  - `csv_import_service.py`：
    - 円建て（`受渡日`）・外貨建て（`国内受渡日`、`yy/mm/dd` 形式対応）から `settlement_date` を抽出
    - `detect_new_transactions` の差分計算を `set` から **`collections.Counter` の差**へ変更（同口座・同日・同額の複数約定が潰れないようにする）
- **`dividend_service.py` / `routes/dividends.py`**
  - `create_dividend`：`ensure_account_exists` → INSERT → `update_single_holding_pl`
  - `list_dividends` / `monthly` / `by-symbol` に `?account_id=` 追加（一覧には `Account.name` を JOIN）
  - `POST /dividends/import/preview`：`account_id: int = Form(...)` 必須＆該当口座の既存配当のみで差分検出（`dividend_csv_import_service.py` も `Counter` 差分へ統一）
- **`portfolio_service.py` / `routes/portfolio.py`**
  - `GET /portfolio/summary?account_id=`：指定時は `list_holdings(..., account_id=account_id)` と `Dividend.account_id == account_id` で集計
  - `get_portfolio_history` / `get_latest_portfolio_history` / `update_and_notify` の前週比較クエリ：**すべて `PortfolioHistory.account_id.is_(None)` を明示**
  - `create_portfolio_history`：同じ `recorded_at = now_jst()` で、全体合算（`account_id=None`）1行＋各口座（`list_holdings(..., account_id=acc.account_id)` ベース）の口座別スナップショット各1行を保存
- **`mcp/tools.py`**：`AccountHoldingOutput` に `account_id`, `account_name` を追加してスキーマ整合を維持（`holdings` テーブルは変更しないため他への波及なし）

---

### 5.3 フロントエンド設計（`src/web`）

- **状態管理**：`src/web/src/lib/stores/account-store.ts`（Zustand、`selectedAccountId: number | null`、初期値 `null`＝全口座合算）
- **API層**：[types.ts](../src/web/src/lib/api/types.ts) / [keys.ts](../src/web/src/lib/api/keys.ts) / [client.ts](../src/web/src/lib/api/client.ts)
  - `getAccounts`, `getAccountsNisaSummary` を追加
  - 口座フィルタ対象の SWR キーを `accountId` 付きの関数に統一
  - `uploadCsvForPreview(file, accountId)` / `uploadDividendCsvForPreview(file, accountId)` で `account_id` を送信
- **口座スイッチャー**：`src/web/src/components/layout/account-switcher.tsx` を [app-layout.tsx](../src/web/src/components/layout/app-layout.tsx) ヘッダーへ配置（`[ 全口座 | 自分 | 長男 | 次男 ]`）
- **ダッシュボード**：
  - `selectedAccountId` に応じて `summary` / `trades` / `dividends` / `holdings` を切替
  - `AssetChart`・`WeeklyPerformanceCard` は全口座合算データのまま表示し、個別口座選択時は「全口座合算」バッジを付けて前提を明示
  - `NisaLimitGauge` は `GET /api/v1/accounts/nisa-summary` を利用し、全口座時は各口座ぶん並べて表示（`adult`: 成長240万＋つみたて120万、`minor`: こどもNISAつみたて60万）、個別口座時は選択中口座のみ表示
- **保有状況・単元株判定・銘柄詳細**：
  - [holding-lot.ts](../src/web/src/lib/holding-lot.ts) の `ジュニアNISA` ハードコードを撤去し、`account_id` ごとの合算株数 `>= 100` で判定
  - `HoldingsTable` は全口座表示時に銘柄名の下へ保有口座バッジを表示
  - [Holdings.tsx](../src/web/src/routes/Holdings.tsx) の「全銘柄を再計算」ボタン後はキャッシュ上書きせず対象キーを `revalidate`
  - `HoldingSummarySection` の「口座別保有数」を「口座名 → 預かり区分ごとの株数」のグルーピング表示に拡張（`HoldingNoteSection` は変更なし）
- **取引・配当テーブル**：
  - `TransactionsTable` に「口座」列を追加し、既存「口座」列を「預かり区分」へ改名
  - `DividendsTable` / `HoldingDividendsSection` に「口座」列を追加
- **CSVインポート（[TransactionImport.tsx](../src/web/src/routes/TransactionImport.tsx)）**：
  - 取引・配当それぞれステップ1に口座プルダウン（初期値未選択・未選択時はファイル選択を無効化）
  - ステップ2上部に「取り込み先口座：**〇〇**」を強調バナー表示

---

## 6. テスト・運用上の注意点

### テスト計画
- **バックエンド（`src/api`）**
  - `conftest.py` の `create_transaction` / `create_dividend` で未指定時にデフォルト口座IDを補完して既存テストを維持
  - 追加テスト：
    1. `GET /accounts/`・RLS隔離（他ユーザー口座ID指定は404）＋複合FK整合性
    2. `position_calculator` / `rebuild_position`：別口座間での売却数量チェック・移動平均・実現損益の独立性、同一口座内の旧NISA→特定払出（預かり区分跨ぎ売却）および同日売買（買付→売却順）の正常計算、**部分売却→追加購入→再売却の移動平均精度**、全売却後の再購入で過去単価が残らないこと、過去日付取引の後追い登録（株式分割済み銘柄含む）で調整値と実現損益が正しく再計算されること
    3. 個別口座 `GET /holdings?account_id=`・`GET /portfolio/summary?account_id=` と家族合算の数値一致、および親売却済み・子保有中銘柄の合算維持
    4. CSVインポート結合テスト（プレビュー → 確定 → NISA集計まで一貫して `settlement_date` が保存・集計されること、兄弟2口座の同日同額積立＆同口座の同日同額2回約定が `Counter` 差分で正しく処理されること、**一部行が数量不足で失敗しても SAVEPOINT で不正な売却がDBに残らないこと**）
    5. 12月末約定・翌年1月受渡の買付が翌年の NISA 枠（`GET /accounts/nisa-summary`）に集計されること、`adult`（240/120万）と `minor`（0/60万）の上限切替
    6. `create_portfolio_history` が全体＋口座別スナップショットを保存し、`get_portfolio_history` / `get_latest_portfolio_history` / `update_and_notify` 前週比較が全体行（`account_id IS NULL`）のみを拾うこと
    7. `stock/jobs/reassign_account.py` のロジックテスト（dry-run・違反一覧・移行・訂正・再構築）
    8. `GET /transactions/?symbol=...&include_unrealized_pl=true` で `TransactionWithPL` に `account_id` / `account_name` / `settlement_date` が含まれること
- **フロントエンド（`src/web`）**
  - `holding-lot.test.ts`、`nisa-limit-gauge.test.tsx`、`transactions-table.test.tsx`、`TransactionImport` の口座未選択ブロックのテストを追加・更新

### リリース・運用上の必須確認事項
1. **着手前の本番データ健全性チェック**：本番DBで銘柄ごとの累積数量（分割調整後）がマイナスになる銘柄がないか確認する（なお旧NISA→特定口座への払出による預かり区分跨ぎ売却は口座単位リプレイによりそのまま正常処理される）。
2. **Alembic + RLS の実環境検証**：通常テスト（`conftest.py`）は `metadata.create_all()` ＋スーパーユーザーで動くため、非特権DBロールで `alembic upgrade head` / `downgrade` / `FORCE RLS` / `POST /users/`（管理者による新規ユーザー＋デフォルト口座作成）が通ることを自動テスト（`tests/test_alembic_rls_migration.py`）およびローカル環境で確認する。
3. **既存数値の差分確認**：総平均→口座別移動平均への切替により既存 `average_cost` / `realized_pl` が微変動する。移行ジョブの `--dry-run` で変更前後を確認して記録する。
4. **2027年1月最初のこどもNISA実CSVの確認**：現行の `csv_import_service.py` は `"NISA"` を一律 `"NISA(成長投資枠)"` に変換しているため、もしこどもNISAの実CSVが `"NISA"` 表記で出た場合は `minor` 口座で成長投資枠に誤分類される。1月最初の約定CSVの預り区分表記を確認するまで子供ゲージの確定運用を行わず、必要に応じてマッピングを調整する。
5. **チェックとドキュメント同期**：`ruff format/check`、`pytest`、`pnpm check/test`、`AGENTS.md`/`CLAUDE.md`/`README.md` の同期更新。
