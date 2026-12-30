/** 週間パフォーマンス（騰落率ランキングの1銘柄） */
export type StockWeeklyPerformance = {
  symbol: string
  name: string
  latest_price: number
  old_price: number
  change_rate: number
}
