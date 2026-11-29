import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { testnetFixture } from './helpers/testnet.mjs'
import { PaymentIntentService } from '../dist/web3/payment-intent.service.js'
import { OrderCommands } from '../dist/orders/order-commands.js'
import { chainScope, lockChain, deploymentDigest } from '../dist/web3/escrow-projector.js'
import { assertChainGate } from '../dist/web3/chain-gate.js'
import { transact } from '../dist/database/transaction.js'
import { safeFailure } from '../dist/common/failure-diagnostics.js'

// Observe the actual SQL boundary, preserving all real PG queries and locks.
function observedClient(client, chainAttempt) {
  return new Proxy(client,{get(target,key) {
    if(key==='$transaction') return (work,opts)=>target.$transaction(tx=>work(new Proxy(tx,{get(t,k) {
      if(k==='$queryRaw') return (strings,...values)=>{
        if(strings.join('').includes('pg_advisory_xact_lock')) chainAttempt()
        return t.$queryRaw(strings,...values)
      }
      return Reflect.get(t,k)
    }})),opts)
    return Reflect.get(target,key)
  }})
}
for(const path of ['payment-lockOrder','new-order']) {
  test(`S04b real PG ${path} cannot hold Account/Listing while waiting for chain lock`,async()=>{
    const t=await testnetFixture()
    try {
      const h='0x'+'a'.repeat(64)
      t.config.chainDeployment={deploymentBlock:'0',escrowCodeHash:h,tokenCodeHash:h,
        administrator:'0x'+'b'.repeat(40),arbitrator:'0x'+'c'.repeat(40)}
      await t.db.client.scanCheckpoint.create({data:{scope:chainScope(t.config),
        configHash:deploymentDigest(t.config,t.config.chainDeployment),deploymentBlock:0n,height:0n,hash:h,
        status:'active',globals:{paused:false}}})
      let held, attempted
      const chainHeld=new Promise(r=>held=r), chainAttempted=new Promise(r=>attempted=r)
      const client=observedClient(t.db.client,attempted)
      const service=new PaymentIntentService(client,t.auth,t.payout,t.security.ledger,null,null,null,t.config,async()=>{})
      const orderId=await t.db.market.create(t.f.buyer,randomUUID(),t.f.input)
      await t.db.client.order.update({where:{id:orderId},data:{settlementMode:'testnet_escrow'}})
      // Existing buyer user is needed only by lockOrder; issue a real session.
      const account=await t.db.client.account.findUniqueOrThrow({where:{id:t.f.buyer}})
      const user=await t.db.client.$transaction(tx=>t.auth.issueSession(tx,account,undefined,'email_code_dev'))
      const holder=transact(t.db.client,async tx=>{
        await lockChain(tx,chainScope(t.config)); held()
        await chainAttempted
        const ids=[t.f.buyer,t.f.seller].sort()
        for(const id of ids) await tx.$queryRaw`SELECT "id" FROM "Account" WHERE "id"=${id}::uuid FOR UPDATE`
        await tx.$queryRaw`SELECT "id" FROM "Listing" WHERE "id"=${t.f.listing.id}::uuid FOR UPDATE`
        await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id"=${orderId}::uuid FOR UPDATE`
      },{maxAttempts:1})
      await chainHeld
      let contender
      if(path==='payment-lockOrder') contender=transact(client,tx=>service.lockOrder(tx,user,orderId),{maxAttempts:1})
      else {
        // This reserve hook is the real chain gate boundary used after order snapshot creation.
        // Only eligibility is substituted; business creation/idempotency/locking remain real.
        t.payout.assertNewOrderEligibility=async()=>null
        await t.db.client.digitalInventory.update({where:{listingId:t.f.listing.id},data:{availability:'available',activeOrderId:null}})
        const orders=new OrderCommands(client,t.payout,tx=>assertChainGate(tx,t.config))
        contender=orders.create(t.f.buyer,randomUUID(),{...t.f.input,settlementMode:'testnet_escrow'},{maxAttempts:1})
      }
      const results=await Promise.allSettled([holder,contender])
      console.log(JSON.stringify({case:path,results:results.map(r=>r.status==='rejected'?{status:r.status,code:r.reason.code,failure:safeFailure(r.reason)}:{status:r.status})}))
      assert.deepEqual(results.map(r=>r.status),['fulfilled','fulfilled'])
    }finally{await t.close()}
  })
}
