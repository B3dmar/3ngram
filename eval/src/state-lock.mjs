// SPDX-License-Identifier: Apache-2.0
// One command at a time per state file (#538): `<state>.lock`, created
// exclusively. It guards one machine's copy of a state file only; two machines
// or CI jobs need their own serialization.
//
// A lock is never taken over, not even from a dead process: two commands that
// both find it dead could each remove the other's new lock, and a second
// holder can pay for a second batch. It is refused with what is known about
// the holder, and a person deletes the file.
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { ContentFreeError, safeErrorField } from './content-free-error.mjs'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

function readHolder(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Whether the holder runs, as far as this host can tell. */
function liveness({ pid, host }) {
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) {
    return 'which cannot be checked from this host'
  }
  try {
    process.kill(pid, 0) // signal 0 only asks whether the process exists
  } catch (error) {
    if (error.code === 'ESRCH') return 'which is no longer running on this host'
  }
  return 'which is still running'
}

function refusal(path) {
  const holder = readHolder(path)
  const who = holder
    ? `pid ${safeErrorField(holder.pid)} on ${safeErrorField(holder.host)} (${safeErrorField(holder.command)}, since ${safeErrorField(holder.since)}), ${liveness(holder)}`
    : 'a holder that cannot be read'
  return new ContentFreeError(
    `the state file is locked: ${path} is held by ${who}. Wait for it to finish; if it was killed, check that nothing else uses this state file, delete the lock file and run again`,
  )
}

/** Run `work` holding the lock; it is released on return, on a throw and on a signal. */
export async function withStateLock(statePath, command, work) {
  const path = `${statePath}.lock`
  const token = randomUUID()
  const since = new Date().toISOString()
  const holder = { token, pid: process.pid, host: hostname(), command, since }
  try {
    writeFileSync(path, `${JSON.stringify(holder)}\n`, { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') throw refusal(path)
    throw new ContentFreeError(
      `cannot create the lock file ${path} (${safeErrorField(error.code)})`,
    )
  }
  const release = () => {
    // Only our own: a person may have deleted it and another command locked since.
    if (readHolder(path)?.token === token) rmSync(path, { force: true })
  }
  const onSignal = (signal) => {
    release()
    process.kill(process.pid, signal) // `once` removed this listener: the default action applies
  }
  for (const signal of SIGNALS) process.once(signal, onSignal)
  try {
    return await work()
  } finally {
    for (const signal of SIGNALS) process.removeListener(signal, onSignal)
    release()
  }
}
