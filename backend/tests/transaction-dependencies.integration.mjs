import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { sandbox } from './helpers/database.mjs'
import { isolatedLedger } from './helpers/wallet-ledger.mjs'
import { AuthService } from '../dist/auth/auth.service.js'
import { WalletAuthService } from '../dist/auth/wallet-auth.service.js'
import { fileSessionGuard } from '../dist/delivery-files/authorization.js'
import { CheckpointPaymentObserver } from '../dist/web3/payment-observer.js'
import { chainScope, deploymentDigest } from '../dist/web3/escrow-projector.js'
import { readConfig } from '../dist/config.js'

// Five independently acquired transactions fill the real default pool before work starts.
function saturated(client) {
  let arrived=0, release
  const ready=new Promise(r=>release=r)
  return new Proxy(client, {get(target,key) {
    if(key==='$transaction') return (work,opts) => target.$transaction(async tx=>{
      await tx.$queryRaw`SELECT 1`
      if(++arrived===5) release()
      await ready
      return work(tx)
    }, {...opts,timeout:10000})
    return Reflect.get(target,key)
  }})
}
async function setup() {
  const db=await sandbox(), security=await isolatedLedger()
  const auth=new AuthService(db.client,readConfig({DATABASE_URL:db.url.toString()}),security.ledger)
  const users=[]
  for(let i=0;i<5;i++) {
    const a=await db.client.account.create({data:{loginName:randomUUID(),displayName:'s04 pool'}})
    users.push(await db.client.$transaction(tx=>auth.issueSession(tx,a,undefined,'email_code_dev')))
  }
  const client=saturated(db.client)
  return {db,security,auth,users,client,close:async()=>{await db.close();await security.close()}}
}
test('S04c five concurrent file guards authenticate on their existing PG connections',async()=>{
  const t=await setup()
  try {
    const results=await Promise.allSettled(t.users.map(user=>t.client.$transaction(async tx=>{
      await fileSessionGuard(user,t.auth)(tx)
      return tx.session.count({where:{tokenHash:user.tokenHash,revokedAt:null}})
    })))
    assert.deepEqual(results.map(r=>r.status==='fulfilled'?r.value:r.reason.code??r.reason.message),[1,1,1,1,1])
    const user=t.users[0]
    await t.db.client.session.update({where:{tokenHash:user.tokenHash},data:{revokedAt:new Date()}})
    await assert.rejects(t.db.client.$transaction(tx=>fileSessionGuard(user,t.auth)(tx)),/UNAUTHENTICATED/)
  }finally{await t.close()}
})
for(const operation of ['action','provider']) {
  test(`S04c five concurrent wallet ${operation} operations recheck state inside the existing PG transaction`,async()=>{
    const t=await setup()
    try {
      const address='0x'+'a'.repeat(40)
      const wallets=new WalletAuthService(t.client,t.auth,t.security.ledger,{chainId:11155111,
        escrow:'0x'+'b'.repeat(40),appOrigin:'http://localhost:3000',assertEoa:async()=>{}})
      const proofs=[]
      const verifiedAt=new Date()
      for(const user of t.users) {
        const email=`${user.account.id}@gmail.com`
        const identity=await t.db.client.accountIdentity.create({data:{
          accountId:user.account.id,provider:'email',subject:email,email,verifiedAt,verificationSource:'dev_inbox'
        }})
        proofs.push(await t.db.client.walletChallenge.create({data:{
          accountId:user.account.id,chainId:11155111,kind:operation==='action'?'reauth':'provider_email',purpose:'bind',
          wallet:address,bindingVersion:0,recoveryEpoch:t.security.epoch,sessionHash:user.tokenHash,
          requestHash:randomUUID(),payload:{escrow:'0x'+'b'.repeat(40),provider:'email',source:'email_code_dev',
            identityId:identity.id,email,identityVerifiedAt:verifiedAt.toISOString()},
          expiresAt:new Date(Date.now()+300000)
        }}))
      }
      const results=await Promise.allSettled(t.users.map((user,i)=>operation==='action'
        ?wallets.createActionChallenge(user,proofs[i].id,'bind',address,randomUUID())
        :wallets.providerTransaction(user,proofs[i].id,'email',async(tx,row)=>{
          await tx.walletChallenge.update({where:{id:row.id},data:{kind:'reauth'}})
          return {id:row.id}
        })))
      assert.deepEqual(results.map(r=>r.status),Array(5).fill('fulfilled'),
        JSON.stringify(results.map(r=>r.status==='rejected'?{code:r.reason.code,message:r.reason.message}:r.status)))
      assert.equal(await t.db.client.walletChallenge.count({where:{kind:operation==='action'?'action':'reauth'}}),5)
      const stale=await t.db.client.walletChallenge.create({data:{
        accountId:t.users[0].account.id,chainId:11155111,kind:operation==='action'?'reauth':'provider_email',
        purpose:'bind',wallet:address,bindingVersion:1,recoveryEpoch:t.security.epoch,
        sessionHash:t.users[0].tokenHash,requestHash:randomUUID(),payload:{escrow:'0x'+'b'.repeat(40),provider:'email'},
        expiresAt:new Date(Date.now()+300000)
      }})
      if(operation==='action') await assert.rejects(wallets.createActionChallenge(t.users[0],stale.id,'bind',address,randomUUID()),/INVALID_CREDENTIALS/)
      else await assert.rejects(wallets.providerTransaction(t.users[0],stale.id,'email',async()=>assert.fail('stale proof must not execute work')),/INVALID_CREDENTIALS/)
      assert.equal((await t.db.client.walletChallenge.findUniqueOrThrow({where:{id:stale.id}})).consumedAt,null)
      await t.db.client.session.update({where:{tokenHash:t.users[0].tokenHash},data:{revokedAt:new Date()}})
      await assert.rejects(wallets.current(t.users[0]),/UNAUTHENTICATED/)
    }finally{await t.close()}
  })
}
for (const funded of [false,true]) test(`S04c five checkpoint observers use caller transactions for cursor/projection reads (funded=${funded})`,async()=>{
  const db=await sandbox()
  try {
    const h='0x'+'c'.repeat(64), config={chainId:11155111,escrow:'0x'+'b'.repeat(40),token:'0x'+'a'.repeat(40)},
      deployment={deploymentBlock:'0',escrowCodeHash:h,tokenCodeHash:h,administrator:'0x'+'d'.repeat(40),arbitrator:'0x'+'e'.repeat(40)}
    await db.client.scanCheckpoint.create({data:{scope:chainScope(config),configHash:deploymentDigest(config,deployment),
      deploymentBlock:0n,height:10n,hash:h,status:'active'}})
    const snapshot={height:'10',hash:h}, state={orderState:funded?'Funded':'None'}
    if(funded) await db.client.escrowProjection.create({data:{scope:chainScope(config),chainOrderId:h,
      state:'Funded',stockId:h,amountAtoms:'1',data:{},height:10n,blockHash:h}})
    const observer=new CheckpointPaymentObserver(db.client,{config,deployment,
      readVerifiedSnapshot:async()=>snapshot,atHeight:async()=>snapshot,readIntent:async()=>state})
    const client=saturated(db.client)
    const results=await Promise.allSettled(Array.from({length:5},()=>client.$transaction(tx=>observer.readIntent({orderId:h},tx))))
    assert.deepEqual(results.map(r=>r.status==='fulfilled'?r.value.orderState:r.reason.code??r.reason.message),Array(5).fill(funded?'Funded':'None'))
  }finally{await db.close()}
})

test('S04c five transaction-attempt reports authenticate without borrowing a sixth business connection',async()=>{
  const { fixture }=await import('./helpers/database.mjs')
  const { TransactionAttemptService }=await import('../dist/web3/transaction-attempt.js')
  const t=await setup()
  try {
    const f=await fixture(t.db,'digital'), ids=[]
    for(const u of t.users) {
      const id=await t.db.market.create(u.account.id,randomUUID(),f.input)
      await t.db.client.order.update({where:{id},data:{settlementMode:'testnet_escrow'}})
      ids.push(id)
    }
    const service=new TransactionAttemptService(t.client,t.auth,{config:{chainId:11155111,escrow:'0x'+'b'.repeat(40)}})
    const results=await Promise.allSettled(t.users.map((u,i)=>service.reportAttempt(u,ids[i],'0x'+'c'.repeat(64),randomUUID())))
    assert.deepEqual(results.map(r=>r.status),Array(5).fill('fulfilled'))
    assert.equal(await t.db.client.transactionAttempt.count(),5)
  }finally{await t.close()}
})
