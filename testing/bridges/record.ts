/** `npm run test:live:record`: the live check, keeping its answers as the snapshot (set here so the script works in every shell). */
process.env.BRIDGES_RECORD = '1'
await import('./live.test.ts')
