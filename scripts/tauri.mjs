import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tauri from '@tauri-apps/cli'

const args = process.argv.slice(2)
const rustDir = fileURLToPath(new URL('../src-tauri/', import.meta.url))

function debDirectory() {
  const metadata = execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
    cwd: rustDir, encoding: 'utf8',
  })
  const targetFlag = args.findIndex(arg => arg === '--target' || arg === '-t')
  const target = targetFlag === -1
    ? args.find(arg => arg.startsWith('--target='))?.slice(9) ?? process.env.CARGO_BUILD_TARGET
    : args[targetFlag + 1]
  return join(JSON.parse(metadata).target_directory, target || '', 'release', 'bundle', 'deb')
}

// A non-clean build may share its output directory with earlier releases.
function installers(dir) {
  const files = new Map()
  if (!dir || !existsSync(dir)) return files
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^Antigravity Tools_.*\.deb$/.test(entry.name)) continue
    const file = join(dir, entry.name)
    files.set(file, statSync(file, { bigint: true }).ctimeNs)
  }
  return files
}

// Tauri creates a gzip DEB. Replace it atomically before the publisher hashes it.
function compressDeb(file) {
  if (existsSync(`${file}.sig`)) {
    throw new Error('Compress the desktop package before signing the DEB')
  }
  const tmp = mkdtempSync(join(dirname(file), '.compact-'))
  const root = join(tmp, 'root')
  const output = join(tmp, 'desktop.deb')
  try {
    execFileSync('dpkg-deb', ['--raw-extract', file, root], { timeout: 120_000 })
    const binaries = readdirSync(join(root, 'usr', 'bin'))
    if (binaries.length !== 1 || binaries[0] !== 'antigravity-tools') {
      throw new Error(`Unexpected desktop binaries: ${binaries.join(', ')}`)
    }
    execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '-z6', '--build', root, output], { timeout: 600_000 })
    execFileSync('dpkg-deb', ['--info', output])
    const size = statSync(output).size
    renameSync(output, file)
    console.log(`Desktop DEB (xz): ${file} (${(size / 1048576).toFixed(2)} MiB)`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

try {
  const release = process.platform === 'linux' && ['build', 'bundle'].includes(args[0])
    && !args.some(arg => ['-d', '--debug', '--no-bundle', '-h', '--help'].includes(arg))
  const dir = release ? debDirectory() : null
  const previous = installers(dir)
  await tauri.run(args, 'tauri')
  for (const [file, stamp] of installers(dir)) {
    if (previous.get(file) !== stamp) compressDeb(file)
  }
} catch (error) {
  tauri.logError(error.message)
  process.exitCode = 1
}
