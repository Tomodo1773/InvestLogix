/** 利用者の分離（所有者の接続）。RLSを迂回するため、アプリ側の user_id の絞り込み漏れを検出する */
import { afterAll, beforeEach } from "vitest"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import { useExternalApis } from "./fixtures.ts"
import { itKeepsUsersIsolated } from "./user-isolation.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

itKeepsUsersIsolated()
