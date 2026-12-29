import { create } from "zustand"

interface AccountStoreState {
  /** null は「全口座（合算）」を表す */
  selectedAccountId: number | null
  setSelectedAccountId: (accountId: number | null) => void
}

export const useAccountStore = create<AccountStoreState>()((set) => ({
  selectedAccountId: null,
  setSelectedAccountId: (accountId) => set({ selectedAccountId: accountId }),
}))
