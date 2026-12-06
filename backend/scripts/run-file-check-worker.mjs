#!/usr/bin/env node
import { runFileCheckWorker } from './file-check-worker-loop.mjs'
import { readConfig } from '../dist/config.js'
import { DatabaseService } from '../dist/database/database.service.js'
import { PrivateFileService } from '../dist/delivery-files/upload.service.js'
import { GaragePrivateObjectStore } from '../dist/delivery-files/object-store.js'
import { DockerFileChecker } from '../dist/delivery-files/check-worker.js'

const config = readConfig(process.env),
  privateFiles = config.privateFiles
if (!privateFiles) throw new Error('Explicit private file and checker configuration required')
const db = new DatabaseService(config.databaseUrl, config.databasePool)
await db.onModuleInit()
const service = new PrivateFileService(
  db.client,
  new GaragePrivateObjectStore(privateFiles.store),
  privateFiles.budget,
  privateFiles.uploadKey
)
const checker = new DockerFileChecker(privateFiles.checker)
let stopped = false
process.on('SIGTERM', () => {
  stopped = true
})
process.on('SIGINT', () => {
  stopped = true
})
try {
  await runFileCheckWorker({
    service,
    client: db.client,
    checker,
    scratchRoot: privateFiles.scratchRoot,
    once: process.argv.includes('--once'),
    isStopped: () => stopped
  })
} finally {
  await db.onModuleDestroy()
}
