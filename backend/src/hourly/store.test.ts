import { describe, expect, it } from 'vitest'
import { productionHourlyStoreContract } from '../test/production-hourly-store-contract'
import { MemoryProductionHourlyStore } from './store'

describe('the in-memory hourly production store', () => {
  it('keeps reports and runs as the Postgres store does', async () => {
    await productionHourlyStoreContract(new MemoryProductionHourlyStore(), expect)
  })
})
