import { describe, expect, it } from 'vitest'
import { productionStopStoreContract } from '../test/production-stop-store-contract'
import { MemoryProductionStopStore } from './store'

describe('the in-memory production stop store', () => {
  it('keeps stops as the Postgres store does', async () => {
    await productionStopStoreContract(new MemoryProductionStopStore(), expect)
  })
})
