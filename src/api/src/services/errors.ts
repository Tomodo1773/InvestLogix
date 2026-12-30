// サービス層のドメインエラー。HTTPステータスへの変換は app.ts の onError で行う

/** 銘柄が見つからない */
export class StockNotFoundError extends Error {}

/** 同一銘柄・同一分割基準日の分割情報がすでに登録されている */
export class DuplicateStockSplitError extends Error {}

/** 指定された口座が見つからない */
export class AccountNotFoundError extends Error {}

/** 売却数量が保有数量を超えている */
export class InsufficientHoldingQuantityError extends Error {}

/** 入力値が業務ルールに反する（現行の ValueError に相当し、400で返す） */
export class InvalidRequestError extends Error {}
