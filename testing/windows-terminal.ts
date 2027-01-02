/**
 * Starts Node.js with the arguments given, reading its keys from the console this process has. For
 * the tests on Windows, where the keys come from windows-console.ps1 and the output is still a pipe.
 */
import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'

// Opened for writing too: switching the echo off needs it.
const keys = openSync('\\\\.\\CONIN$', 'r+')
spawn(process.execPath, process.argv.slice(2), { stdio: [keys, 1, 1] }).on('exit', (code) => process.exit(code ?? 1))
