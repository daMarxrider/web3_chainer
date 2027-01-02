import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('the Windows command starts the program from a folder with any name', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chainer-command-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // A repository of two files: the script, and a program that prints what it was started with.
  const repo = join(root, "Löwe's é 100% %TEMP% & 日本 #1")
  const local = join(root, 'Zoë')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, 'apps/cli/src'), { recursive: true })
  copyFileSync(fileURLToPath(new URL('windows-command.ts', import.meta.url)), join(repo, 'scripts/windows-command.ts'))
  writeFileSync(join(repo, 'apps/cli/src/main.ts'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')

  const env = { ...process.env, LOCALAPPDATA: local }
  execFileSync(process.execPath, [join(repo, 'scripts/windows-command.ts')], { env })

  const dir = join(local, 'Microsoft', 'WindowsApps')
  for (const file of ['chainer.cmd', 'chainer.mjs']) assert.match(readFileSync(join(dir, file), 'utf8'), /^[\x00-\x7f]+$/, file)
  const args = ['send', 'two words']
  const out =
    process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/c', 'chainer', ...args], { env: { ...env, PATH: `${dir}${delimiter}${process.env.PATH}` }, encoding: 'utf8' })
      : execFileSync(process.execPath, [join(dir, 'chainer.mjs'), ...args], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), args)
})
