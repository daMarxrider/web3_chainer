#!/usr/bin/env node
// Adds the `chainer` command on Windows, for scripts/install-windows.ps1:
//
//   node scripts/windows-command.ts
//
// cmd reads a .cmd file in the console's code page and takes a "%" as the start of a variable, so
// the folder of this repository cannot stand in one safely. chainer.cmd therefore starts
// chainer.mjs next to it, which has the folder as a URL: plain ASCII, whatever the folder's name.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const local = process.env.LOCALAPPDATA
if (!local) throw new Error('LOCALAPPDATA is not set; this script is for Windows')
// This folder is on every user's PATH by default.
const dir = join(local, 'Microsoft', 'WindowsApps')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'chainer.mjs'), `import ${JSON.stringify(new URL('../apps/cli/src/main.ts', import.meta.url).href)}\n`)
// Not %~dp0: cmd gets that wrong when the command is called in quotes.
writeFileSync(join(dir, 'chainer.cmd'), '@echo off\r\nnode "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\chainer.mjs" %*\r\n')
