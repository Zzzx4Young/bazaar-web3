import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { sandbox } from './helpers/database.mjs'
import { transact } from '../dist/database/transaction.js'
import * as errors from '../dist/database/database-errors.js'
import { mapApplicationError } from '../dist/common/domain-error.js'
import { safeFailure } from '../dist/common/failure-diagnostics.js'

test('S04a real PG statement cancellation rolls back its insert; same operation may be resubmitted', async () => {
  const db = await sandbox()
  try {
    let calls = 0, caught
    try {
      await transact(db.client, async tx => {
        calls++
        await tx.account.create({ data: { loginName: 's04-timeout', displayName: 'timeout' } })
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '60ms'")
        await tx.$queryRaw`SELECT pg_sleep(0.2)`
      })
    } catch (e) { caught = e }
    assert.ok(caught)
    console.log(JSON.stringify({case:'statement', failure:safeFailure(caught)}))
    assert.equal(calls, 1)
    assert.equal(await db.client.account.count(), 0)
    assert.deepEqual(mapApplicationError(caught), {status:503,code:'DATABASE_UNAVAILABLE',retryable:true})
    assert.deepEqual(errors.transactionTimeout(caught), {phase:'work',outcome:'rolled_back'})
    await transact(db.client, tx => tx.account.create({data:{loginName:'s04-timeout',displayName:'retry'}}))
    assert.equal(await db.client.account.count(), 1)
  } finally { await db.close() }
})
test('S04a real Prisma interactive expiry rolls back, does not replay and maps 503', async () => {
  const db = await sandbox()
  try {
    let caught, calls=0
    try { await transact(db.client, async tx => {
      calls++
      await tx.account.create({data:{loginName:'s04-expiry',displayName:'expiry'}})
      await delay(10100)
      await tx.account.count()
    }) } catch(e) { caught=e }
    assert.ok(caught)
    console.log(JSON.stringify({case:'interactive-expiry',failure:safeFailure(caught)}))
    assert.equal(calls,1)
    assert.equal(await db.client.account.count(),0)
    assert.deepEqual(mapApplicationError(caught),{status:503,code:'DATABASE_UNAVAILABLE',retryable:true})
    assert.deepEqual(errors.transactionTimeout(caught),{phase:'work',outcome:'rolled_back'})
  } finally { await db.close() }
})

test('S04a a lost COMMIT acknowledgement is unknown; same-key replay returns the one durable order', async () => {
  const { fixture } = await import('./helpers/database.mjs')
  const { OrderCommands } = await import('../dist/orders/order-commands.js')
  const { randomUUID } = await import('node:crypto')
  const db = await sandbox()
  try {
    let transactions = 0, loseAck = true, caught
    const client = new Proxy(db.client, {get(target,key) {
      if(key==='$transaction') return async(...args)=>{
        transactions++
        const value=await target.$transaction(...args)
        if(loseAck) { loseAck=false; throw Object.assign(new Error('lost COMMIT acknowledgement'),{code:'P2028'}) }
        return value
      }
      return Reflect.get(target,key)
    }})
    const f=await fixture(db), key=randomUUID(), commands=new OrderCommands(client)
    try { await commands.create(f.buyer,key,f.input) } catch(e) { caught=e }
    assert.ok(caught)
    assert.equal(transactions,1)
    assert.deepEqual(mapApplicationError(caught),{status:503,code:'DATABASE_UNAVAILABLE',retryable:true})
    assert.deepEqual(errors.transactionTimeout(caught),{phase:'commit',outcome:'unknown'})
    const original=await db.client.order.findFirstOrThrow()
    assert.equal(await commands.create(f.buyer,key,f.input),original.id)
    assert.equal(await db.client.order.count(),1)
    assert.equal(await db.client.orderEvent.count(),1)
    await assert.rejects(commands.create(f.buyer,key,{...f.input,version:999}),/IDEMPOTENCY_CONFLICT/)
  } finally { await db.close() }
})

test('S04a real five-connection pool admission timeout never enters work', async () => {
  const { DatabaseService } = await import('../dist/database/database.service.js')
  const db=await sandbox()
  const pool=new DatabaseService(db.url.toString(),{max:5,connectionTimeoutMs:6000,idleTimeoutMs:10000,statementTimeoutMs:3000})
  await pool.onModuleInit()
  let arrived=0, ready, release, entries=0, caught
  const full=new Promise(r=>ready=r), gate=new Promise(r=>release=r)
  const holders=Array.from({length:5},()=>pool.client.$transaction(async tx=>{
    await tx.$queryRaw`SELECT 1`
    if(++arrived===5) ready()
    await gate
  },{timeout:10000}))
  try {
    await full
    try { await transact(pool.client, async()=>{entries++}) } catch(e) { caught=e }
    assert.ok(caught)
    console.log(JSON.stringify({case:'pool-admission',failure:safeFailure(caught)}))
    assert.equal(entries,0)
    assert.deepEqual(mapApplicationError(caught),{status:503,code:'DATABASE_UNAVAILABLE',retryable:true})
    assert.deepEqual(errors.transactionTimeout(caught),{phase:'begin',outcome:'not_started'})
  } finally {
    release(); await Promise.allSettled(holders)
    await pool.onModuleDestroy(); await db.close()
  }
})
