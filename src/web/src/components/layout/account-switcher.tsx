import useSWR from "swr"
import { Button } from "@/components/ui/button"
import { getAccounts } from "@/lib/api/client"
import { SWR_KEYS } from "@/lib/api/keys"
import { useAccountStore } from "@/lib/stores/account-store"

export function AccountSwitcher() {
  const { data: accounts } = useSWR(SWR_KEYS.accounts, getAccounts)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const setSelectedAccountId = useAccountStore((state) => state.setSelectedAccountId)

  if (!accounts || accounts.length <= 1) {
    return null
  }

  return (
    <div
      role="group"
      aria-label="表示口座の切り替え"
      className="flex w-fit max-w-full flex-wrap items-center gap-1 rounded-md border bg-muted/40 p-1"
    >
      <Button
        type="button"
        variant={selectedAccountId === null ? "default" : "ghost"}
        size="sm"
        className="h-7 px-2.5 text-xs"
        onClick={() => setSelectedAccountId(null)}
      >
        全口座
      </Button>
      {accounts.map((account) => (
        <Button
          key={account.account_id}
          type="button"
          variant={selectedAccountId === account.account_id ? "default" : "ghost"}
          size="sm"
          className="h-7 px-2.5 text-xs"
          onClick={() => setSelectedAccountId(account.account_id)}
        >
          {account.name}
        </Button>
      ))}
    </div>
  )
}
