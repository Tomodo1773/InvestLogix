import useSWR from "swr"
import { Button } from "@/components/ui/button"
import { getAccounts } from "@/lib/api/client"
import { SWR_KEYS } from "@/lib/api/keys"
import { useAccountStore } from "@/lib/stores/account-store"
import { cn } from "@/lib/utils"

interface AccountSwitcherProps {
  className?: string
}

export function AccountSwitcher({ className }: AccountSwitcherProps) {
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
      className={cn(
        "flex w-fit max-w-full flex-wrap items-center gap-1 rounded-md border bg-muted/40 p-1",
        className
      )}
    >
      <Button
        type="button"
        variant={selectedAccountId === null ? "default" : "ghost"}
        size="sm"
        aria-pressed={selectedAccountId === null}
        className="h-auto min-h-7 max-w-full whitespace-normal break-all px-2.5 py-1 text-left text-xs"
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
          aria-pressed={selectedAccountId === account.account_id}
          className="h-auto min-h-7 max-w-full whitespace-normal break-all px-2.5 py-1 text-left text-xs"
          onClick={() => setSelectedAccountId(account.account_id)}
        >
          {account.name}
        </Button>
      ))}
    </div>
  )
}
