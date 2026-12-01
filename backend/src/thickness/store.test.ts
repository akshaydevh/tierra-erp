import { describe, expect, it } from 'vitest'
import { thicknessStoreContract } from '../test/thickness-store-contract'
import { MemoryThicknessStore } from './store'

describe('the in-memory thickness store', () => {
  it('keeps targets, posts and checks as the Postgres store does', async () => {
    await thicknessStoreContract(new MemoryThicknessStore(), expect)
  })
})
