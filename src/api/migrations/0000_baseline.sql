-- ベースライン: Alembic 25本（head: c7d8e9f0a1b2）を適用した PostgreSQL 16 のスキーマ。
-- 作り方: 空のPG16へ `alembic upgrade head` → `pg_dump --schema-only --no-owner --exclude-table=alembic_version`
-- → psqlメタコマンド・SET・コメントを除去し、先頭にロール作成を足した。本番には適用済みとして記録だけ行う。

-- ロールはDBをまたいで共有されるため、すでにあれば使う。ログインの許可は適用後に手で行う（infra/README.md）
DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'investlogix_app') THEN
        CREATE ROLE investlogix_app NOLOGIN;
    END IF;
END $$;

CREATE TYPE public.account_types AS ENUM (
    'ジュニアNISA',
    '旧NISA',
    'NISA(つみたて投資枠)',
    'NISA(成長投資枠)',
    '特定'
);

CREATE TYPE public.nisa_types AS ENUM (
    'adult',
    'minor'
);

CREATE TYPE public.security_types AS ENUM (
    'STOCK',
    'ETF',
    'REIT',
    'FUND'
);

CREATE TYPE public.transaction_types AS ENUM (
    'buy',
    'sell'
);

CREATE TABLE public.accounts (
    account_id integer NOT NULL,
    user_id integer NOT NULL,
    name character varying(50) NOT NULL,
    nisa_type public.nisa_types DEFAULT 'adult'::public.nisa_types NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

ALTER TABLE ONLY public.accounts FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.accounts_account_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.accounts_account_id_seq OWNED BY public.accounts.account_id;

CREATE TABLE public.dividend (
    dividend_id integer NOT NULL,
    user_id integer NOT NULL,
    symbol character varying(15) NOT NULL,
    payment_date timestamp with time zone NOT NULL,
    shares_owned double precision NOT NULL,
    total_amount double precision NOT NULL,
    tax double precision,
    fee double precision,
    account_id integer NOT NULL
);

ALTER TABLE ONLY public.dividend FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.dividend_dividend_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.dividend_dividend_id_seq OWNED BY public.dividend.dividend_id;

CREATE TABLE public.holdings (
    user_id integer NOT NULL,
    symbol character varying(15) NOT NULL,
    quantity double precision NOT NULL,
    average_cost double precision NOT NULL,
    total_cost double precision NOT NULL,
    current_price double precision,
    market_value double precision,
    realized_pl double precision,
    total_dividend double precision,
    unrealized_pl double precision,
    unrealized_pl_percentage double precision,
    last_updated timestamp with time zone,
    total_pl double precision,
    total_pl_percentage double precision,
    note character varying(2000),
    current_price_usd double precision,
    market_value_usd double precision
);

ALTER TABLE ONLY public.holdings FORCE ROW LEVEL SECURITY;

CREATE TABLE public.portfolio_history (
    history_id integer NOT NULL,
    user_id integer NOT NULL,
    date timestamp with time zone NOT NULL,
    total_cost double precision NOT NULL,
    total_market_value double precision NOT NULL,
    total_unrealized_pl double precision NOT NULL,
    total_unrealized_pl_percentage double precision NOT NULL,
    total_realized_pl double precision NOT NULL,
    total_dividend double precision NOT NULL,
    total_pl double precision DEFAULT '0'::numeric NOT NULL,
    total_pl_percentage double precision DEFAULT '0'::numeric NOT NULL,
    account_id integer
);

ALTER TABLE ONLY public.portfolio_history FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.portfolio_history_history_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.portfolio_history_history_id_seq OWNED BY public.portfolio_history.history_id;

CREATE TABLE public.price_history (
    symbol character varying(15) NOT NULL,
    date date NOT NULL,
    open double precision NOT NULL,
    high double precision NOT NULL,
    low double precision NOT NULL,
    close double precision NOT NULL,
    volume bigint,
    last_updated timestamp with time zone
);

CREATE TABLE public.stock_jpx_details (
    symbol character varying(15) NOT NULL,
    sector_17_code character varying(2),
    sector_17_name character varying(50),
    sector_33_code character varying(4),
    sector_33_name character varying(50),
    market_segment character varying(20) NOT NULL,
    market_code character varying(20),
    market_name character varying(50),
    margin_trading boolean,
    last_updated timestamp with time zone
);

CREATE TABLE public.stock_splits (
    split_id integer NOT NULL,
    symbol character varying(15) NOT NULL,
    split_date timestamp with time zone NOT NULL,
    split_ratio double precision NOT NULL,
    created_at timestamp with time zone,
    user_id integer NOT NULL
);

ALTER TABLE ONLY public.stock_splits FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.stock_splits_split_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.stock_splits_split_id_seq OWNED BY public.stock_splits.split_id;

CREATE TABLE public.stock_us_details (
    symbol character varying(15) NOT NULL,
    gics_sector character varying(50),
    gics_industry character varying(50),
    sp500_component boolean,
    market character varying(20) NOT NULL
);

CREATE TABLE public.stocks (
    symbol character varying(15) NOT NULL,
    name character varying(100) NOT NULL,
    name_en character varying(100),
    market character varying(20) NOT NULL,
    security_type public.security_types NOT NULL,
    currency character varying(3) NOT NULL,
    last_updated timestamp with time zone
);

CREATE TABLE public.transactions (
    transaction_id integer NOT NULL,
    user_id integer NOT NULL,
    symbol character varying(15) NOT NULL,
    transaction_type public.transaction_types NOT NULL,
    quantity double precision NOT NULL,
    price double precision NOT NULL,
    usd_price double precision,
    adjusted_price double precision,
    transaction_date timestamp with time zone,
    account_type public.account_types NOT NULL,
    fee double precision NOT NULL,
    tax double precision NOT NULL,
    realized_pl double precision NOT NULL,
    adjusted_quantity double precision,
    account_id integer NOT NULL,
    settlement_date date
);

ALTER TABLE ONLY public.transactions FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.transactions_transaction_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.transactions_transaction_id_seq OWNED BY public.transactions.transaction_id;

CREATE TABLE public.users (
    user_id integer NOT NULL,
    username character varying(50) NOT NULL,
    email character varying(100) NOT NULL,
    created_at timestamp with time zone,
    is_admin boolean,
    slack_user_id character varying(100)
);

CREATE SEQUENCE public.users_user_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.users_user_id_seq OWNED BY public.users.user_id;

ALTER TABLE ONLY public.accounts ALTER COLUMN account_id SET DEFAULT nextval('public.accounts_account_id_seq'::regclass);

ALTER TABLE ONLY public.dividend ALTER COLUMN dividend_id SET DEFAULT nextval('public.dividend_dividend_id_seq'::regclass);

ALTER TABLE ONLY public.portfolio_history ALTER COLUMN history_id SET DEFAULT nextval('public.portfolio_history_history_id_seq'::regclass);

ALTER TABLE ONLY public.stock_splits ALTER COLUMN split_id SET DEFAULT nextval('public.stock_splits_split_id_seq'::regclass);

ALTER TABLE ONLY public.transactions ALTER COLUMN transaction_id SET DEFAULT nextval('public.transactions_transaction_id_seq'::regclass);

ALTER TABLE ONLY public.users ALTER COLUMN user_id SET DEFAULT nextval('public.users_user_id_seq'::regclass);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (account_id);

ALTER TABLE ONLY public.dividend
    ADD CONSTRAINT dividend_pkey PRIMARY KEY (dividend_id);

ALTER TABLE ONLY public.portfolio_history
    ADD CONSTRAINT portfolio_history_pkey PRIMARY KEY (history_id);

ALTER TABLE ONLY public.price_history
    ADD CONSTRAINT price_history_pkey PRIMARY KEY (symbol, date);

ALTER TABLE ONLY public.stock_jpx_details
    ADD CONSTRAINT stock_jpx_details_pkey PRIMARY KEY (symbol);

ALTER TABLE ONLY public.stock_splits
    ADD CONSTRAINT stock_splits_pkey PRIMARY KEY (split_id);

ALTER TABLE ONLY public.stock_us_details
    ADD CONSTRAINT stock_us_details_pkey PRIMARY KEY (symbol);

ALTER TABLE ONLY public.stocks
    ADD CONSTRAINT stocks_pkey PRIMARY KEY (symbol);

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_pkey PRIMARY KEY (transaction_id);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT uq_accounts_user_account UNIQUE (user_id, account_id);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT uq_accounts_user_name UNIQUE (user_id, name);

ALTER TABLE ONLY public.portfolio_history
    ADD CONSTRAINT uq_portfolio_history_user_account_date UNIQUE NULLS NOT DISTINCT (user_id, account_id, date);

ALTER TABLE ONLY public.holdings
    ADD CONSTRAINT uq_user_symbol PRIMARY KEY (user_id, symbol);

ALTER TABLE ONLY public.stock_splits
    ADD CONSTRAINT uq_user_symbol_split_date UNIQUE (user_id, symbol, split_date);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT uq_users_slack_user_id UNIQUE (slack_user_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_username_key UNIQUE (username);

CREATE INDEX ix_dividend_user_account_payment_date ON public.dividend USING btree (user_id, account_id, payment_date, dividend_id);

CREATE INDEX ix_dividend_user_id_payment_date_dividend_id ON public.dividend USING btree (user_id, payment_date, dividend_id);

CREATE INDEX ix_transactions_user_account_date ON public.transactions USING btree (user_id, account_id, transaction_date, transaction_id);

CREATE INDEX ix_transactions_user_id_transaction_date_transaction_id ON public.transactions USING btree (user_id, transaction_date, transaction_id);

CREATE INDEX ix_transactions_user_symbol_account_type ON public.transactions USING btree (user_id, symbol, account_type);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE ONLY public.dividend
    ADD CONSTRAINT dividend_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.dividend
    ADD CONSTRAINT dividend_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE ONLY public.dividend
    ADD CONSTRAINT fk_dividend_user_account FOREIGN KEY (user_id, account_id) REFERENCES public.accounts(user_id, account_id);

ALTER TABLE ONLY public.portfolio_history
    ADD CONSTRAINT fk_portfolio_history_user_account FOREIGN KEY (user_id, account_id) REFERENCES public.accounts(user_id, account_id);

ALTER TABLE ONLY public.stock_splits
    ADD CONSTRAINT fk_stock_splits_user_id FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT fk_transactions_user_account FOREIGN KEY (user_id, account_id) REFERENCES public.accounts(user_id, account_id);

ALTER TABLE ONLY public.holdings
    ADD CONSTRAINT holdings_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.holdings
    ADD CONSTRAINT holdings_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE ONLY public.portfolio_history
    ADD CONSTRAINT portfolio_history_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE ONLY public.price_history
    ADD CONSTRAINT price_history_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.stock_jpx_details
    ADD CONSTRAINT stock_jpx_details_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.stock_splits
    ADD CONSTRAINT stock_splits_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.stock_us_details
    ADD CONSTRAINT stock_us_details_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_symbol_fkey FOREIGN KEY (symbol) REFERENCES public.stocks(symbol);

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(user_id);

ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;

CREATE POLICY accounts_user_isolation ON public.accounts USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.dividend ENABLE ROW LEVEL SECURITY;

CREATE POLICY dividend_user_isolation ON public.dividend USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.holdings ENABLE ROW LEVEL SECURITY;

CREATE POLICY holdings_user_isolation ON public.holdings USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.portfolio_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY portfolio_history_user_isolation ON public.portfolio_history USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.price_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY price_history_app_access ON public.price_history TO investlogix_app USING (true);

ALTER TABLE public.stock_jpx_details ENABLE ROW LEVEL SECURITY;

CREATE POLICY stock_jpx_details_app_access ON public.stock_jpx_details TO investlogix_app USING (true);

ALTER TABLE public.stock_splits ENABLE ROW LEVEL SECURITY;

CREATE POLICY stock_splits_user_isolation ON public.stock_splits USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.stock_us_details ENABLE ROW LEVEL SECURITY;

CREATE POLICY stock_us_details_app_access ON public.stock_us_details TO investlogix_app USING (true);

ALTER TABLE public.stocks ENABLE ROW LEVEL SECURITY;

CREATE POLICY stocks_app_access ON public.stocks TO investlogix_app USING (true);

ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY transactions_user_isolation ON public.transactions USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

CREATE POLICY users_app_insert ON public.users FOR INSERT TO investlogix_app WITH CHECK (true);

CREATE POLICY users_app_select ON public.users FOR SELECT TO investlogix_app USING (true);

CREATE POLICY users_app_update ON public.users FOR UPDATE TO investlogix_app USING ((user_id = (NULLIF(current_setting('app.current_user_id'::text, true), ''::text))::integer));

GRANT USAGE ON SCHEMA public TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.accounts TO investlogix_app;

GRANT USAGE ON SEQUENCE public.accounts_account_id_seq TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dividend TO investlogix_app;

GRANT USAGE ON SEQUENCE public.dividend_dividend_id_seq TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.holdings TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.portfolio_history TO investlogix_app;

GRANT USAGE ON SEQUENCE public.portfolio_history_history_id_seq TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.price_history TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.stock_jpx_details TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.stock_splits TO investlogix_app;

GRANT USAGE ON SEQUENCE public.stock_splits_split_id_seq TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.stock_us_details TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.stocks TO investlogix_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.transactions TO investlogix_app;

GRANT USAGE ON SEQUENCE public.transactions_transaction_id_seq TO investlogix_app;

GRANT SELECT,INSERT ON TABLE public.users TO investlogix_app;

GRANT UPDATE(slack_user_id) ON TABLE public.users TO investlogix_app;

GRANT USAGE ON SEQUENCE public.users_user_id_seq TO investlogix_app;

