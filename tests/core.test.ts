import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  parseSshConfigContent,
  EnvironmentRegistry,
  createDefaultConfig
} from '../src/main/ssh/configParser'
import {
  SshControlMaster,
  classifySshError,
  isChannelLimitError,
  parseControlMasterPid
} from '../src/main/ssh/controlMaster'
import {
  buildRemoteTmuxBootstrapCommand,
  extractMideTmuxMarker,
  isTmuxDetachOutput,
  parseOscNotifications,
  parseRecoverableTmuxOutput,
  stripEraseScrollback
} from '../src/main/terminal/terminalManager'
import { UnifiedVfs, decodeTextBuffer } from '../src/main/fs/vfs'
import { OpenSshSftpPool } from '../src/main/fs/sftpClient'
import { TransferManager } from '../src/main/fs/transferManager'
import {
  SearchManager,
  filterFatalSearchStderr,
  parseGrepLine,
  parseRgJsonLine,
  scoreQuickOpenCandidate
} from '../src/main/search/searchManager'
import { enhancedCppLanguage, enhancedPythonLanguage, enhancedShellLanguage } from '../src/shared/syntaxGrammars'
import {
  classifySymbolMatch,
  extractCppQualifier,
  extractDocumentSymbols,
  getSiblingHeaderSourceCandidates,
  isNavigableSymbol,
  parseCppIncludeAtLine
} from '../src/shared/symbolIntel'
import { decodeOsc52Payload } from '../src/shared/osc52'
import { TerminalFrameBuffer } from '../src/shared/terminalFrameBuffer'
import {
  analyzePasteSafety,
  cleanCopiedText,
  flattenPasteToSingleLine,
  mapIterm2KeyEvent,
  parseMacOsFilenamesPlist,
  sanitizePasteText,
  splitIntoPtyChunks
} from '../src/shared/terminalKeymap'
// @ts-expect-error internal monaco esm module for unit testing Monarch compilation
import { compile } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js'
// @ts-expect-error internal monaco esm module for unit testing Monarch tokenization
import { MonarchTokenizer } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js'
import type { Environment, SearchDoneEvent, SearchMatch, TransferTask } from '../src/shared/types'

let tmpRoot: string

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multiplex-ide-test-'))
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('Config File & SSH Config Parser', () => {
  it('seeds a clean public default config containing only the Local workspace', () => {
    const def = createDefaultConfig()
    expect(def.theme).toBe('monokai')
    expect(def.showAllSshConfigHosts).toBe(false)
    expect(def.workspaces).toHaveLength(1)
    expect(def.workspaces[0]).toMatchObject({ id: 'local', name: 'Local', kind: 'local', defaultPath: '~' })
  })

  it('persists and hot-reloads local config.json edits cleanly', () => {
    const userData = path.join(tmpRoot, 'userdata')
    const cfgPath = path.join(tmpRoot, 'config.json')
    const reg = new EnvironmentRegistry(userData, cfgPath)

    expect(fs.existsSync(cfgPath)).toBe(true)
    expect(reg.list().map((e) => e.name)).toEqual(['Local'])

    // Add a custom SSH host and edit config.json on disk to verify hot-reload
    const added = reg.addOrUpdateCustom({
      name: 'dev-server',
      host: 'dev-server',
      defaultPath: '~/workspace',
      useTmux: true
    })
    expect(added.defaultPath).toBe('~/workspace')

    const edited = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    edited.theme = 'mariana'
    edited.workspaces[1].defaultPath = '/data/workspace'
    fs.writeFileSync(cfgPath, JSON.stringify(edited, null, 2))

    const reloaded = reg.reloadFromDisk()
    expect(reloaded.theme).toBe('mariana')
    expect(reloaded.environments.find((e) => e.name === 'dev-server')?.defaultPath).toBe('/data/workspace')
  })

  it('parses hosts, ProxyJump, Port, wildcards, and Include files from ssh_config', () => {
    const incDir = path.join(tmpRoot, 'ssh_inc')
    fs.mkdirSync(incDir, { recursive: true })
    fs.writeFileSync(
      path.join(incDir, 'extra.conf'),
      `
Host dev-server
  HostName 10.20.30.40
  User devuser
  Port 2222
  ProxyJump bastion
`
    )

    const mainConfig = `
Include ${incDir}/*.conf

Host *
  ServerAliveInterval 60

Host gpu-box staging-box
  HostName 192.168.1.10
  User ubuntu
`

    const hosts = parseSshConfigContent(mainConfig, tmpRoot)
    const names = hosts.map((h) => h.alias)
    expect(names).toContain('dev-server')
    expect(names).toContain('gpu-box')
    expect(names).not.toContain('*')

    const dev = hosts.find((h) => h.alias === 'dev-server')!
    expect(dev.hostname).toBe('10.20.30.40')
    expect(dev.user).toBe('devuser')
    expect(dev.port).toBe(2222)
    expect(dev.proxyJump).toBe('bastion')
  })
})

describe('OSC Terminal Notification & Scrollback Protection', () => {
  it('extracts OSC 9, OSC 777, and OSC 99 notifications while ignoring ConEmu progress', () => {
    const stream =
      'normal output \x1b]9;Build finished!\x07 middle ' +
      '\x1b]9;4;1;50\x07 ' +
      '\x1b]777;notify;Agent;Needs approval\x1b\\ ' +
      '\x1b]99;i=1:d=0;Tests passed\x07'

    const notes = parseOscNotifications(stream)
    expect(notes).toHaveLength(3)
    expect(notes[0].body).toBe('Build finished!')
    expect(notes[1]).toEqual({ title: 'Agent', body: 'Needs approval' })
    expect(notes[2].body).toBe('Tests passed')
  })

  it('strips ESC[3J erase-scrollback sequence while keeping normal ANSI output intact', () => {
    const input = 'before\x1b[3J\x1b[2J\x1b[32mafter\x1b[0m'
    expect(stripEraseScrollback(input)).toBe('before\x1b[2J\x1b[32mafter\x1b[0m')
  })
})

describe('Search Parsers & End-to-End Local Search / Goto Files', () => {
  it('parses rg --json output lines accurately', () => {
    const jsonLine = JSON.stringify({
      type: 'match',
      data: {
        path: { text: '/repo/src/app.ts' },
        lines: { text: 'const multiplex = true\n' },
        line_number: 12,
        submatches: [{ start: 6, end: 15 }]
      }
    })
    const matches = parseRgJsonLine(jsonLine, 's1', 'local', '/repo')
    expect(matches).toHaveLength(1)
    expect(matches[0]).toMatchObject({
      envId: 'local',
      filePath: '/repo/src/app.ts',
      relativePath: 'src/app.ts',
      line: 12,
      column: 7,
      matchLength: 9
    })

    // rg submatch offsets are UTF-8 BYTES: "中文 " is 7 bytes but 3 JS chars
    const cjkLine = JSON.stringify({
      type: 'match',
      data: {
        path: { text: '/repo/a.md' },
        lines: { text: '中文 multiplex\n' },
        line_number: 1,
        submatches: [{ start: 7, end: 16 }]
      }
    })
    const cjk = parseRgJsonLine(cjkLine, 's1', 'local', '/repo')
    expect(cjk[0]).toMatchObject({ column: 4, matchLength: 9 })
  })

  it('computes accurate match column in grep fallback parser', () => {
    const m = parseGrepLine('/repo/a.txt:42:prefix WORLD suffix', 's2', 'ssh:dev-server', '/repo', 'world', {
      isCaseSensitive: false
    })
    expect(m).toMatchObject({
      envId: 'ssh:dev-server',
      relativePath: 'a.txt',
      line: 42,
      column: 8,
      matchLength: 5,
      lineText: 'prefix WORLD suffix'
    })
  })

  it('executes fast local ripgrep search and bounded quick-open file listing excluding ignored dirs', async () => {
    const searchDir = path.join(tmpRoot, 'search_ws')
    fs.mkdirSync(path.join(searchDir, 'sub'), { recursive: true })
    fs.mkdirSync(path.join(searchDir, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(searchDir, 'alpha.ts'), 'export const MAGIC_TOKEN = 42\n')
    fs.writeFileSync(path.join(searchDir, 'sub', 'beta.py'), 'print("MAGIC_TOKEN found")\n')
    fs.writeFileSync(path.join(searchDir, 'node_modules', 'pkg', 'ignored.js'), 'MAGIC_TOKEN\n')

    const ctl = new SshControlMaster(path.join(tmpRoot, 'ctl'))
    const collected: SearchMatch[] = []
    let doneEvt: SearchDoneEvent | undefined

    const sm = new SearchManager(ctl, {
      onMatchBatch: (b) => collected.push(...b),
      onDone: (d) => {
        doneEvt = d
      }
    })

    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: searchDir,
      color: '#66d9ef',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    await sm.startSearch(
      {
        searchId: 'test-search',
        query: 'MAGIC_TOKEN',
        targets: [{ envId: 'local', rootPath: searchDir }]
      },
      () => localEnv
    )

    expect(collected.length).toBe(2)
    expect((doneEvt as SearchDoneEvent | undefined)?.totalMatches).toBe(2)

    const files = await sm.listFiles(localEnv, searchDir)
    expect(files.map((f) => f.name).sort()).toEqual(['alpha.ts', 'beta.py'])
  })

  it('suppresses broken-symlink and permission-denied traversal warnings while preserving fatal search errors', async () => {
    // Defense-in-depth stderr filter strips per-path rg/grep traversal noise only
    const noisyStderr = [
      'rg: /workspace/proj/conf: No such file or directory (os error 2)',
      'rg: /workspace/backups/root-only: Permission denied (os error 13)',
      'rg: /workspace/loop: Too many levels of symbolic links (os error 40)',
      'grep: /workspace/missing: No such file or directory'
    ].join('\n')
    expect(filterFatalSearchStderr(noisyStderr)).toBe('')

    // Fatal regex, missing root, and SSH auth errors MUST be preserved
    expect(filterFatalSearchStderr('rg: regex parse error:\n    (?:[unclosed)\nerror: unclosed character class')).toContain(
      'regex parse error'
    )
    expect(filterFatalSearchStderr('Directory not found: /no/such/root')).toBe('Directory not found: /no/such/root')
    expect(filterFatalSearchStderr('Permission denied (publickey,keyboard-interactive).')).toContain(
      'Permission denied (publickey'
    )

    // End-to-end search on a directory containing a broken symlink & symlink loop
    const dirtyDir = path.join(tmpRoot, 'search_broken_links')
    fs.mkdirSync(dirtyDir, { recursive: true })
    fs.symlinkSync(path.join(tmpRoot, 'does_not_exist_target'), path.join(dirtyDir, 'broken_link'))
    fs.symlinkSync(dirtyDir, path.join(dirtyDir, 'self_loop'))
    const queryStr = '                     "Sample_Key_v1_0": {'
    fs.writeFileSync(path.join(dirtyDir, 'config.json'), `{\n${queryStr}\n  }\n}\n`)

    const ctl = new SshControlMaster(path.join(tmpRoot, 'ctl-broken'))
    const collected: SearchMatch[] = []
    let doneEvt: SearchDoneEvent | undefined
    const sm = new SearchManager(ctl, {
      onMatchBatch: (b) => collected.push(...b),
      onDone: (d) => {
        doneEvt = d
      }
    })
    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: dirtyDir,
      color: '#66d9ef',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    await sm.startSearch(
      {
        searchId: 'broken-links-hit',
        query: queryStr,
        targets: [{ envId: 'local', rootPath: dirtyDir }]
      },
      () => localEnv
    )
    expect(collected.length).toBe(1)
    expect(doneEvt?.errors).toEqual([])

    // Invalid regex must still report a real fatal error
    let regexDone: SearchDoneEvent | undefined
    const smRegex = new SearchManager(ctl, {
      onMatchBatch: () => {},
      onDone: (d) => {
        regexDone = d
      }
    })
    await smRegex.startSearch(
      {
        searchId: 'broken-links-bad-regex',
        query: '[unclosed',
        isRegex: true,
        targets: [{ envId: 'local', rootPath: dirtyDir }]
      },
      () => localEnv
    )
    expect(regexDone?.errors.length).toBeGreaterThan(0)
  })

  it('finds deep & symlinked C++ files like my_service_feature_handler.cpp when querying feature_handler.cpp', async () => {
    const realRepo = path.join(tmpRoot, 'real_storage_repo')
    const deepDir = path.join(realRepo, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'service')
    fs.mkdirSync(deepDir, { recursive: true })
    fs.writeFileSync(path.join(deepDir, 'my_service_feature_handler.cpp'), 'void HandleFeature() {}\n')
    fs.writeFileSync(path.join(deepDir, 'my_service_feature_handler.h'), '#pragma once\n')
    fs.writeFileSync(path.join(realRepo, 'feature_store_helper.cpp'), 'int x = 1;\n')

    const symlinkWorkspace = path.join(tmpRoot, 'symlinked_workspace')
    fs.symlinkSync(realRepo, symlinkWorkspace)

    const ctl = new SshControlMaster(path.join(tmpRoot, 'ctl_sym'))
    const sm = new SearchManager(ctl, {
      onMatchBatch: () => {},
      onDone: () => {}
    })

    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: symlinkWorkspace,
      color: '#66d9ef',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    const hits = await sm.searchFiles(localEnv, symlinkWorkspace, 'feature_handler.cpp')
    expect(hits.length).toBeGreaterThanOrEqual(1)
    expect(hits[0].name).toBe('my_service_feature_handler.cpp')

    const headerHits = await sm.searchFiles(localEnv, symlinkWorkspace, 'service handler .h')
    expect(headerHits.some((f) => f.name === 'my_service_feature_handler.h')).toBe(true)

    const s1 = scoreQuickOpenCandidate(
      {
        envId: 'ssh:dev-server',
        filePath: '/w/my_service_feature_handler.cpp',
        relativePath: 'a/b/my_service_feature_handler.cpp',
        name: 'my_service_feature_handler.cpp'
      },
      'feature_handler.cpp'
    )
    const s2 = scoreQuickOpenCandidate(
      {
        envId: 'ssh:dev-server',
        filePath: '/w/feature/my_handler.cpp',
        relativePath: 'feature/my_handler.cpp',
        name: 'my_handler.cpp'
      },
      'feature_handler.cpp'
    )
    expect(s1).toBeGreaterThan(s2)
  })
})

describe('Unified VFS & TransferManager', () => {
  it('recursively transfers folders and streams files with progress updates', async () => {
    const srcDir = path.join(tmpRoot, 'xfer_src')
    const dstDir = path.join(tmpRoot, 'xfer_dst')
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true })
    fs.mkdirSync(dstDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'hello.txt'), 'hello multiplex')
    fs.writeFileSync(path.join(srcDir, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 3, 255]))

    const ctl = new SshControlMaster(path.join(tmpRoot, 'ctl2'))
    const vfs = new UnifiedVfs(ctl)
    const updates: TransferTask[] = []

    const tm = new TransferManager(vfs, (t) => updates.push(t))
    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: tmpRoot,
      color: '#66d9ef',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    const binRead = await vfs.readFile(localEnv, path.join(srcDir, 'nested', 'data.bin'))
    expect(binRead.isBinary).toBe(true)

    const txtRead = await vfs.readFile(localEnv, path.join(srcDir, 'hello.txt'))
    expect(txtRead.isBinary).toBe(false)
    expect(txtRead.content).toBe('hello multiplex')
    expect(txtRead.readOnly).toBeUndefined()

    // Non-UTF-8 (GBK "你好") is decoded for display but flagged read-only so saving can't corrupt it
    const gbk = decodeTextBuffer(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
    expect(gbk).toEqual({ content: '你好', readOnly: true, encoding: 'GB18030' })
    // UTF-8 BOM survives as U+FEFF so it round-trips on save
    expect(decodeTextBuffer(Buffer.from([0xef, 0xbb, 0xbf, 0x61])).content).toBe('\ufeffa')
    expect(decodeTextBuffer(Buffer.from('中文 ok', 'utf8'))).toEqual({ content: '中文 ok' })

    // Local rename must refuse to silently overwrite an existing destination
    fs.writeFileSync(path.join(srcDir, 'other.txt'), 'keep me')
    await expect(
      vfs.rename(localEnv, path.join(srcDir, 'hello.txt'), path.join(srcDir, 'other.txt'))
    ).rejects.toThrow(/already exists/)
    expect(fs.readFileSync(path.join(srcDir, 'other.txt'), 'utf8')).toBe('keep me')
    fs.rmSync(path.join(srcDir, 'other.txt'))

    const task = await tm.enqueue(localEnv, localEnv, {
      sourceEnvId: 'local',
      sourcePath: srcDir,
      targetEnvId: 'local',
      targetDir: dstDir
    })

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const timer = setInterval(() => {
        const latest = tm.list().find((t) => t.id === task.id)
        if (latest?.status === 'completed') {
          clearInterval(timer)
          resolve()
        } else if (latest?.status === 'failed') {
          clearInterval(timer)
          reject(new Error(latest.error))
        } else if (Date.now() - start > 5000) {
          clearInterval(timer)
          reject(new Error('Transfer timeout'))
        }
      }, 30)
    })

    expect(fs.readFileSync(path.join(dstDir, 'xfer_src', 'hello.txt'), 'utf8')).toBe('hello multiplex')
    expect(fs.existsSync(path.join(dstDir, 'xfer_src', 'nested', 'data.bin'))).toBe(true)
    expect(updates.some((u) => u.status === 'completed')).toBe(true)
  })
})

describe('Enhanced Non-LSP C++, Python, and Shell Monarch Grammars', () => {
  it('compiles enhanced C++, Python, and Shell Monarch grammars and tokenizes complex .sh double quotes cleanly', () => {
    const compiledCpp = compile('cpp', enhancedCppLanguage)
    expect(compiledCpp.tokenPostfix).toBe('.cpp')
    expect(compiledCpp.tokenizer.root.length).toBeGreaterThan(10)

    const compiledPy = compile('python', enhancedPythonLanguage)
    expect(compiledPy.tokenPostfix).toBe('.python')
    expect(compiledPy.tokenizer.root.length).toBeGreaterThan(10)

    const compiledSh = compile('shell', enhancedShellLanguage)
    expect(compiledSh.tokenPostfix).toBe('.shell')
    expect(compiledSh.tokenizer.root.length).toBeGreaterThan(10)

    // Verify tricky .sh double-quote & arithmetic patterns NEVER leak state onto subsequent lines!
    const tokenizeLines = (langId: string, compiled: any, lines: string[]) => {
      const tokenizer = new MonarchTokenizer(null, null, langId, compiled, {
        getValue: () => 20000,
        onDidChangeConfiguration: () => ({ dispose() {} })
      })
      let state = tokenizer.getInitialState()
      const perLine: Array<Array<{ offset: number; type: string }>> = []
      for (const line of lines) {
        const res = tokenizer.tokenize(line, false, state)
        state = res.endState
        perLine.push(res.tokens)
      }
      tokenizer.dispose()
      return perLine
    }

    // 1. C++ regression: `//` comments, `// TODO`, `/* ... */` block comments, incomplete `#include`,
    //    unclosed quotes, and raw strings MUST NEVER bleed onto subsequent lines!
    const cppTokens = tokenizeLines('cpp', compiledCpp, [
      '#include <vector>',
      '#include MY_MACRO_HEADER',
      '#include ',
      '// single line comment with NO blank line after it',
      'int a = 1; // inline TODO: check me',
      'int b = 2;',
      '/* block comment with fooTODO and TODO',
      ' * still inside block comment // with slashes and "quotes"',
      ' ***/ int c = 3;',
      'std::string unclosed = "oops forgot closing quote',
      'int d = 4;',
      'std::string lone = "',
      'int e = 5;',
      'const char* multi = "line1 \\',
      'line2"; int f = 6;',
      'const char* raw = R"delim(raw ) " text)delim"; int g = 7;'
    ])
    // Line after `#include ` must be clean root (`//` -> comment.cpp)
    expect(cppTokens[3][0]?.type).toBe('comment.cpp')
    // Line immediately after `//` comment MUST be code (`type.cpp`), NOT leaked `comment.cpp`!
    expect(cppTokens[4][0]?.type).toBe('type.cpp')
    expect(cppTokens[4].some((t) => t.type === 'comment.todo.cpp')).toBe(true)
    // Line immediately after `// inline TODO` MUST also be code (`type.cpp`)!
    expect(cppTokens[5][0]?.type).toBe('type.cpp')
    // Inside `/* ... */`: `fooTODO` stays `comment.cpp`, standalone `TODO` is `comment.todo.cpp`
    expect(cppTokens[6].some((t) => t.type === 'comment.todo.cpp')).toBe(true)
    expect(cppTokens[7].every((t) => t.type === 'comment.cpp')).toBe(true)
    // Code right after `***/` on line 8 MUST resume `type.cpp`!
    expect(cppTokens[8].some((t) => t.type === 'type.cpp')).toBe(true)
    // Code after unclosed `"..."` and lone `"` at EOL MUST resume `type.cpp`!
    expect(cppTokens[10][0]?.type).toBe('type.cpp')
    expect(cppTokens[12][0]?.type).toBe('type.cpp')
    // Backslash-continued string DOES continue onto next line and closes cleanly before `int f = 6;`
    expect(cppTokens[14][0]?.type).toBe('string.cpp')
    expect(cppTokens[14].some((t) => t.type === 'type.cpp')).toBe(true)
    // Raw string with delimiter closes cleanly before `int g = 7;`
    expect(cppTokens[15].some((t) => t.type === 'type.cpp')).toBe(true)

    // 2. Python regression: `#` comments, unclosed strings, and nested dicts inside f-strings
    const pyTokens = tokenizeLines('python', compiledPy, [
      '# comment with TODO inside',
      'x = "unclosed string',
      'def ok():',
      '    s = f"{ {\'k\': 1} }" # trailing comment',
      '    return s'
    ])
    expect(pyTokens[0].some((t) => t.type === 'comment.todo.python')).toBe(true)
    expect(pyTokens[2][0]?.type).toBe('keyword.python')
    expect(pyTokens[3].some((t) => t.type === 'comment.python')).toBe(true)
    expect(pyTokens[4].some((t) => t.type === 'keyword.python')).toBe(true)

    // 3. Shell regression: double quotes, escapes, nested `$()` / `${}`, `(( 1 << n ))`, comments, heredocs
    const shTokens = tokenizeLines('shell', compiledSh, [
      '#!/usr/bin/env bash',
      '  # indented comment with "unmatched quote and apostrophe don\'t break TODO',
      '(( x = 1 << shift_bits ))',
      'MSG="hello \\"escaped\\" world"',
      'OUT="$(echo "nested double quotes" | grep "nested")"',
      'VAL="${MY_VAR:-"default value"}"',
      'cat <<\'EOF\'',
      '  unmatched "quote and \'apostrophe inside heredoc',
      'EOF',
      'echo "after_all_clean"'
    ])
    const lastShTokens = shTokens[shTokens.length - 1]
    expect(shTokens[1].some((t) => t.type === 'comment.todo.shell')).toBe(true)
    expect(lastShTokens[0]?.type).toBe('support.function.shell')
    expect(lastShTokens.some((t) => t.type === 'string.shell')).toBe(true)
  })
})

describe('OSC 52 Remote Clipboard Decoding', () => {
  it('decodes ASCII and UTF-8 Chinese OSC 52 payloads and ignores queries/invalid inputs', () => {
    const asciiB64 = Buffer.from('hello multiplex', 'utf8').toString('base64')
    expect(decodeOsc52Payload(`c;${asciiB64}`)).toBe('hello multiplex')

    const utf8B64 = Buffer.from('你好 MultiplexIDE 剪贴板！', 'utf8').toString('base64')
    expect(decodeOsc52Payload(`c;${utf8B64}`)).toBe('你好 MultiplexIDE 剪贴板！')

    expect(decodeOsc52Payload('c;?')).toBeNull()
    expect(decodeOsc52Payload('invalid-no-semicolon')).toBeNull()
    expect(decodeOsc52Payload('c;!!!not-base64!!!')).toBeNull()
  })
})

describe('SSH ControlMaster Resilience & Multi-Tab Reconnect Deduplication', () => {
  it('enforces bounded ConnectTimeout and fast keepalives on interactive SSH terminals and deduplicates socket resets', async () => {
    const ctlDir = path.join(tmpRoot, 'ctl-test')
    const cm = new SshControlMaster(ctlDir)
    const sshEnv: Environment = {
      id: 'ssh:test-box',
      kind: 'ssh',
      name: 'test-box',
      host: 'test-box',
      hostname: '127.0.0.1',
      port: 2222,
      defaultPath: '~',
      color: '#a6e22e',
      useTmux: true,
      source: 'config',
      status: 'disconnected'
    }

    const interactiveArgs = cm.buildBaseSshArgs(sshEnv, { interactive: true })
    expect(interactiveArgs).toContain('ServerAliveInterval=15')
    expect(interactiveArgs).toContain('ServerAliveCountMax=3')
    expect(interactiveArgs).toContain('ConnectTimeout=20')
    expect(interactiveArgs).toContain('ControlMaster=auto')

    const reuseArgs = cm.buildBaseSshArgs(sshEnv, { batchMode: true, reuseOnly: true })
    expect(reuseArgs).toContain('ControlMaster=no')
    // Strict mux-only: a dead socket must fail fast instead of silently dialing a fresh connection
    expect(reuseArgs).toContain('ProxyCommand=/usr/bin/false')

    // sshd MaxSessions refusals mean the transport is ALIVE (never tear the shared master down)
    expect(isChannelLimitError('channel 11: open failed: administratively prohibited: open failed')).toBe(true)
    expect(isChannelLimitError('mux_client_request_session: session request failed: Session open refused by peer')).toBe(true)
    expect(isChannelLimitError('Connection timed out during banner exchange')).toBe(false)

    // Default ControlPath must stay well below macOS 104-byte Unix socket limit (leaving >= 17B for OpenSSH suffix)
    const defaultCm = new SshControlMaster()
    expect(Buffer.byteLength(defaultCm.getControlPath(sshEnv), 'utf8')).toBeLessThanOrEqual(80)

    // PID parsing, error classification, and tmux detach detection
    expect(parseControlMasterPid('Master running (pid=12345)\r\n')).toBe(12345)
    expect(parseControlMasterPid('Control socket connect: No such file')).toBeNull()
    expect(classifySshError('Host key verification failed.')).toEqual({
      needsInteractiveAuth: false,
      nonRetryable: true
    })
    expect(classifySshError('Permission denied (publickey,keyboard-interactive).')).toEqual({
      needsInteractiveAuth: true,
      nonRetryable: false
    })
    expect(classifySshError('Connection timed out')).toEqual({
      needsInteractiveAuth: false,
      nonRetryable: false
    })
    expect(isTmuxDetachOutput('foo\r\n[detached (from session mide_1_abcd)]\r\n')).toBe(true)
    expect(isTmuxDetachOutput('Connection closed by remote host')).toBe(false)

    const ctlPath = cm.getControlPath(sshEnv)
    fs.writeFileSync(ctlPath, 'stale-socket-placeholder')
    expect(fs.existsSync(ctlPath)).toBe(true)

    // First reset cleans up the stale file
    await cm.resetControlSocket(sshEnv)
    expect(fs.existsSync(ctlPath)).toBe(false)

    // Recreate a file simulating a newly established ControlMaster right after reset;
    // a non-forced reset from a sibling tab within the 3.5s cooldown must NOT delete it!
    fs.writeFileSync(ctlPath, 'fresh-master-placeholder')
    await cm.resetControlSocket(sshEnv)
    expect(fs.existsSync(ctlPath)).toBe(true)

    // Forced reset (e.g. user clicking Reconnect Now or wedged master teardown) removes it immediately!
    await cm.resetControlSocket(sshEnv, { force: true })
    expect(fs.existsSync(ctlPath)).toBe(false)

    // Explicit disconnect (force: true) removes it immediately
    fs.writeFileSync(ctlPath, 'disconnect-placeholder')
    await cm.disconnect(sshEnv)
    expect(fs.existsSync(ctlPath)).toBe(false)
  })

  it('enables tmux -u attach-session -d, 256color, idempotent OSC 52, and mouse wheel bindings', () => {
    const cmd = buildRemoteTmuxBootstrapCommand('mide_1_abcd', '/workspace/demo')
    expect(cmd).toContain('tmux set-option -g mouse on')
    expect(cmd).toContain('tmux set-option -t "$MIDE_S" mouse on')
    expect(cmd).toContain('tmux set-option -t "$MIDE_S" status off')
    expect(cmd).toContain('tmux set-option -t "$MIDE_S" history-limit 50000')
    expect(cmd).toContain('tmux set-option -s default-terminal "$MIDE_TERM"')
    expect(cmd).toContain('aggressive-resize on')
    expect(cmd).toContain('grep -q \'Ms=\'')
    expect(cmd).toContain('set-clipboard on')
    expect(cmd).toContain("select-pane '\\;' send-keys -X -N 3 scroll-up")
    expect(cmd).toContain('exec tmux -u attach-session -d -t "$MIDE_S"')

    // If tmux is installed locally, execute the exact setup snippet against an isolated server
    // to prove shell quoting, idempotent terminal-overrides, and active-command priority end-to-end!
    let hasTmux = false
    try {
      execFileSync('/bin/sh', ['-c', 'command -v tmux >/dev/null 2>&1'])
      hasTmux = true
    } catch {
      hasTmux = false
    }
    if (hasTmux) {
      const sock = `mide_ut_${process.pid}_${Date.now().toString(36)}`
      const runTmuxBootstrap = (raw: string) => {
        const setupOnly = raw
          .replace(/exec tmux -u attach-session -d -t "\$MIDE_S";/, '')
          .replace(/\btmux /g, `tmux -L ${sock} -f /dev/null `)
        return execFileSync('/bin/sh', ['-c', setupOnly], { encoding: 'utf8' })
      }
      try {
        const out = runTmuxBootstrap(cmd)
        const marker = extractMideTmuxMarker(out)
        expect(marker.sessionName).toBe('mide_1_abcd')
        expect(marker.cleaned).toBe('')

        // Running bootstrap a second time must NOT append duplicate terminal-overrides entries!
        runTmuxBootstrap(cmd)
        const overrides = execFileSync('tmux', ['-L', sock, 'show-options', '-s', 'terminal-overrides'], {
          encoding: 'utf8'
        })
        const msLines = overrides.split('\n').filter((l) => l.includes('Ms='))
        expect(msLines.length).toBeLessThanOrEqual(2)

        const mouseOpt = execFileSync('tmux', ['-L', sock, 'show-options', '-t', 'mide_1_abcd', 'mouse'], {
          encoding: 'utf8'
        }).trim()
        expect(mouseOpt).toBe('mouse on')

        const copyKeys = execFileSync('tmux', ['-L', sock, 'list-keys', '-T', 'copy-mode'], {
          encoding: 'utf8'
        })
        const upLine = copyKeys.split('\n').find((l) => l.includes('WheelUpPane')) || ''
        const downLine = copyKeys.split('\n').find((l) => l.includes('WheelDownPane')) || ''
        expect(upLine).toContain('select-pane')
        expect(upLine).toContain('scroll-up')
        expect(downLine).toContain('select-pane')
        expect(downLine).toContain('scroll-down')

        const viKeys = execFileSync('tmux', ['-L', sock, 'list-keys', '-T', 'copy-mode-vi'], {
          encoding: 'utf8'
        })
        const viUpLine = viKeys.split('\n').find((l) => l.includes('WheelUpPane')) || ''
        expect(viUpLine).toContain('select-pane')
        expect(viUpLine).toContain('scroll-up')

        // Now test `attachRecent: true` automatically discovers and reattaches `mide_1_abcd`!
        const reattachOut = runTmuxBootstrap(
          buildRemoteTmuxBootstrapCommand('mide_9_new', '/workspace/demo', {
            attachRecent: true,
            maxAgeSec: 3600
          })
        )
        expect(extractMideTmuxMarker(reattachOut).sessionName).toBe('mide_1_abcd')
      } finally {
        try {
          execFileSync('tmux', ['-L', sock, 'kill-server'], { stdio: 'ignore' })
        } catch {
          // ignore
        }
      }
    }
  })

  it('prioritizes active non-shell commands (e.g. agy) over newer idle shells and parses OSC 9991 markers', () => {
    const now = 1795600000
    const sample = [
      `__NOW__:${now}`,
      `mide_old\t${now - 7200}\t0\tagy\t/workspace\t1\t190x44`,
      `mide_attached\t${now - 100}\t1\tagy\t/workspace\t1\t190x44`,
      `personal_dev\t${now - 60}\t0\tzsh\t/home/user\t1\t190x44`,
      `mide_idle_newer\t${now - 90}\t0\tzsh\t/workspace\t1\t190x44`,
      `mide_agy_older\t${now - 300}\t0\tagy\t/workspace/app\t1\t262x53`,
      `mide_owned\t${now - 50}\t0\tbash\t/workspace\t1\t190x44`
    ].join('\n')

    const list = parseRecoverableTmuxOutput(sample, 3600, new Set(['mide_owned']))
    // Active `agy` session MUST outrank slightly newer empty `zsh` shell!
    expect(list.map((s) => s.name)).toEqual(['mide_agy_older', 'mide_idle_newer'])
    expect(list[0].command).toBe('agy')
    expect(list[0].ageSec).toBe(300)
    expect(list[0].size).toBe('262x53')
    expect(list[1].ageSec).toBe(90)

    // With includeGhostAttached: true, ghost-attached unowned sessions are still recoverable behind unattached ones
    const withGhost = parseRecoverableTmuxOutput(sample, 3600, new Set(['mide_owned']), {
      includeGhostAttached: true
    })
    expect(withGhost.map((s) => s.name)).toEqual(['mide_agy_older', 'mide_idle_newer', 'mide_attached'])

    const extracted = extractMideTmuxMarker('before\x1b]9991;mide_agy_older\x07after')
    expect(extracted.sessionName).toBe('mide_agy_older')
    expect(extracted.cleaned).toBe('beforeafter')
  })
})

describe('Anti-Flicker Terminal Frame Coalescer', () => {
  it('holds DEC 2026 synchronized frames across split SSH chunks and flushes synchronously on ESU (0ms extra lag)', () => {
    const flushed: string[] = []
    let timeoutCb: (() => void) | null = null
    const buf = new TerminalFrameBuffer((b) => flushed.push(b), {
      scheduleTimeout: (cb) => {
        timeoutCb = cb
        return () => {
          if (timeoutCb === cb) timeoutCb = null
        }
      }
    })

    // Split `\x1b[?2026h` across two TCP chunks + erase + redraw + `\x1b[?2026l`
    buf.push('\x1b[?20')
    buf.push('26h\x1b[2J\x1b[H')
    expect(flushed).toEqual([])
    expect(timeoutCb).not.toBeNull() // Safety watchdog armed

    buf.push('rendered TUI line\x1b[?2026l')
    // Flushes synchronously in 0ms as soon as ESU completes (no extra rAF frame penalty!)
    expect(flushed).toEqual(['\x1b[2J\x1b[Hrendered TUI line'])
    expect(timeoutCb).toBeNull()
    buf.dispose()
  })

  it('coalesces tmux 2.8 cursor-hide redraw cycles (`?25l` ... `?25h`) and persistent hidden-cursor TUI bursts', () => {
    const flushed: string[] = []
    let timeoutCb: (() => void) | null = null
    let fakeNow = 100
    const buf = new TerminalFrameBuffer((b) => flushed.push(b), {
      now: () => fakeNow,
      scheduleTimeout: (cb) => {
        timeoutCb = cb
        return () => {
          if (timeoutCb === cb) timeoutCb = null
        }
      }
    })

    // Case A: `?25l` + erase held until `?25h` arrives, then flushed synchronously in 0ms
    buf.push('\x1b[?25l\x1b[2K\r')
    expect(flushed).toEqual([])
    expect(timeoutCb).not.toBeNull()

    buf.push('agy prompt > \x1b[?25h')
    expect(flushed).toEqual(['\x1b[?25l\x1b[2K\ragy prompt > \x1b[?25h'])
    expect(timeoutCb).toBeNull()

    // Case B: TUI app (`agy` thinking/spinner) hid cursor in an earlier packet (`cursor_flag=0`),
    // then 80ms later sends a multi-packet `\x1b[row;colH` + `\x1b[K` redraw WITHOUT `?25l`/`?25h`
    flushed.length = 0
    buf.push('\x1b[?25l')
    expect(flushed).toEqual(['\x1b[?25l']) // No erase yet -> flushed immediately, cursorKnownHidden=true
    flushed.length = 0

    fakeNow = 200
    buf.push('\x1b[38;1H\x1b[Kspinner ')
    expect(flushed).toEqual([]) // Held for sliding burst quiet window!
    fakeNow = 201
    buf.push('\x1b[39;1H\x1b[K> thinking...')
    expect(flushed).toEqual([])
    expect(timeoutCb).not.toBeNull()
    timeoutCb!() // 4ms quiet window elapsed -> entire multi-packet frame flushed atomically!
    expect(flushed).toEqual(['\x1b[38;1H\x1b[Kspinner \x1b[39;1H\x1b[K> thinking...'])
    buf.dispose()
  })

  it('flushes interactive typing echo synchronously in 0ms and carries split TrueColor CSI sequences across TCP packets', () => {
    const flushed: string[] = []
    let timeoutCb: (() => void) | null = null
    const buf = new TerminalFrameBuffer((b) => flushed.push(b), {
      scheduleTimeout: (cb) => {
        timeoutCb = cb
        return () => {
          if (timeoutCb === cb) timeoutCb = null
        }
      }
    })

    buf.push('a')
    expect(timeoutCb).toBeNull()
    expect(flushed).toEqual(['a'])

    buf.push('\x1b[?25lhello\x1b[?25h')
    expect(timeoutCb).toBeNull()
    expect(flushed).toEqual(['a', '\x1b[?25lhello\x1b[?25h'])

    // Split long TrueColor foreground+background SGR sequence across two TCP packets
    flushed.length = 0
    buf.push('prefix\x1b[38;2;255;128;64;48;2;')
    expect(flushed).toEqual(['prefix'])
    buf.push('10;20;30mRGB\x1b[0m')
    expect(flushed).toEqual(['prefix', '\x1b[38;2;255;128;64;48;2;10;20;30mRGB\x1b[0m'])

    // Verify tmux bootstrap enables DEC 2026 sync feature, OSC titles & allow-passthrough
    const bootstrap = buildRemoteTmuxBootstrapCommand('mide_1')
    expect(bootstrap).toContain("terminal-features ',xterm*:sync'")
    expect(bootstrap).toContain('set-titles on')
    expect(bootstrap).toContain('allow-passthrough on')
    buf.dispose()
  })
})

describe('iTerm2 macOS Keymap & Multi-Line Paste Safety', () => {
  it('maps macOS Natural Text Editing & Shift+Enter while preserving IME composition', () => {
    const base = { type: 'keydown', metaKey: false, altKey: false, ctrlKey: false, shiftKey: false }

    expect(mapIterm2KeyEvent({ ...base, metaKey: true, key: 'ArrowLeft' })).toBe('\x01')
    expect(mapIterm2KeyEvent({ ...base, metaKey: true, key: 'ArrowRight' })).toBe('\x05')
    expect(mapIterm2KeyEvent({ ...base, metaKey: true, key: 'Backspace' })).toBe('\x15')
    expect(mapIterm2KeyEvent({ ...base, altKey: true, key: 'ArrowLeft' })).toBe('\x1bb')
    expect(mapIterm2KeyEvent({ ...base, altKey: true, key: 'ArrowRight' })).toBe('\x1bf')
    expect(mapIterm2KeyEvent({ ...base, altKey: true, key: 'Backspace' })).toBe('\x1b\x7f')
    expect(mapIterm2KeyEvent({ ...base, shiftKey: true, key: 'Enter' })).toBe('\x1b\r')

    // Never intercept IME composition (Chinese Pinyin / Japanese preedit)
    expect(mapIterm2KeyEvent({ ...base, shiftKey: true, key: 'Enter', isComposing: true })).toBeNull()
    expect(mapIterm2KeyEvent({ ...base, altKey: true, key: 'Backspace', keyCode: 229 })).toBeNull()
    // Ignore keyup & plain keys
    expect(mapIterm2KeyEvent({ ...base, type: 'keyup', metaKey: true, key: 'ArrowLeft' })).toBeNull()
    expect(mapIterm2KeyEvent({ ...base, key: 'Enter' })).toBeNull()
  })

  it('guards multi-line pastes only when bracketed paste mode is off and flattens cleanly', () => {
    expect(analyzePasteSafety('ls -la', false).safe).toBe(true)
    expect(analyzePasteSafety('line1\nline2\nline3', true).safe).toBe(true)

    const unsafe = analyzePasteSafety('rm -rf /tmp/foo\necho done\n', false)
    expect(unsafe.safe).toBe(false)
    expect(unsafe.lineCount).toBe(2)
    expect(unsafe.preview).toBe('rm -rf /tmp/foo')

    expect(flattenPasteToSingleLine('  git status \r\n  git diff \n')).toBe('git status git diff')
  })

  it('cleans copied text, strips bracketed-paste injection, chunks large PTY pastes safely, and parses macOS Finder plists', () => {
    // Trailing-space trim preserves indentation
    expect(cleanCopiedText('  const x = 1   \n    return x\t \n', { trimTrailingSpaces: true })).toBe(
      '  const x = 1\n    return x\n'
    )
    // Join wrapped URL without injecting spaces
    expect(
      cleanCopiedText('https://example.com/very/long/\npath/to/file?foo=bar\n&baz=1', { joinLines: true })
    ).toBe('https://example.com/very/long/path/to/file?foo=bar&baz=1')
    // Join wrapped shell command cleanly with spaces
    expect(cleanCopiedText('git commit\n  -m "hello"', { joinLines: true })).toBe('git commit -m "hello"')

    // Sanitize bracketed paste escape injection & NUL bytes
    expect(sanitizePasteText('safe\x1b[201~evil\x1b[200~\x00end')).toBe('safeevilend')

    // Chunking preserves surrogate pairs (emoji) and trailing CSI markers cleanly
    const prefix = 'a'.repeat(63) + '🔥' + 'b'.repeat(70) + '\x1b[201~'
    const chunks = splitIntoPtyChunks(prefix, 64)
    expect(chunks.join('')).toBe(prefix)
    // Surrogate pair '🔥' (2 UTF-16 code units) must NOT be split across chunk 0 and chunk 1
    expect(chunks[0].length).toBe(63)
    expect(chunks[1].startsWith('🔥')).toBe(true)

    // macOS NSFilenamesPboardType XML plist parsing
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><array>
  <string>/Users/alice/docs/a &amp; b.png</string>
  <string>/tmp/test&apos;s.txt</string>
</array></plist>`
    expect(parseMacOsFilenamesPlist(plist)).toEqual(["/Users/alice/docs/a & b.png", "/tmp/test's.txt"])
  })
})

describe('Lightweight C++ Code Intelligence & Workspace Symbol References', () => {
  it('extracts C++ outline symbols, parses #include targets, resolves sibling headers, and classifies definitions', () => {
    const cppSource = [
      '#include "core/my_handler.h"',
      '#define MAX_ITEMS 128',
      'namespace engine {',
      'class MyHandler {',
      ' public:',
      '  int Process(int x);',
      '};',
      'int MyHandler::Process(int x) {',
      '  return x + MAX_ITEMS;',
      '}',
      '}'
    ].join('\n')

    const inc = parseCppIncludeAtLine('#include "core/my_handler.h"')
    expect(inc?.target).toBe('core/my_handler.h')
    expect(inc?.isSystem).toBe(false)

    const siblings = getSiblingHeaderSourceCandidates('/repo/src/my_handler.cpp')
    expect(siblings).toContain('/repo/src/my_handler.h')
    expect(siblings).toContain('/repo/include/my_handler.h')

    expect(extractCppQualifier('  MyHandler::Process(42);', 14)).toBe('MyHandler')
    expect(isNavigableSymbol('MyHandler', 'cpp')).toBe(true)
    expect(isNavigableSymbol('return', 'cpp')).toBe(false)

    expect(classifySymbolMatch('class MyHandler {', 'MyHandler', 'cpp', '/repo/my_handler.h')).toBe('definition')
    expect(classifySymbolMatch('class MyHandler;', 'MyHandler', 'cpp', '/repo/fwd.h')).toBe('declaration')
    expect(classifySymbolMatch('int MyHandler::Process(int x) {', 'Process', 'cpp', '/repo/my_handler.cpp')).toBe('definition')
    expect(classifySymbolMatch('  int Process(int x);', 'Process', 'cpp', '/repo/my_handler.h')).toBe('declaration')
    expect(classifySymbolMatch('  handler.Process(42);', 'Process', 'cpp', '/repo/main.cpp')).toBe('reference')
    expect(classifySymbolMatch('  // Process comment', 'Process', 'cpp', '/repo/main.cpp')).toBe('comment')

    const syms = extractDocumentSymbols(cppSource, 'cpp')
    expect(syms.map((s) => s.name)).toEqual(['MAX_ITEMS', 'engine', 'MyHandler', 'MyHandler::Process'])
  })

  it('finds and ranks C++ definitions ahead of declarations and references across files', async () => {
    const cppRepo = path.join(tmpRoot, 'cpp_nav_repo')
    fs.mkdirSync(cppRepo, { recursive: true })
    const headerPath = path.join(cppRepo, 'order_book.h')
    const implPath = path.join(cppRepo, 'order_book.cpp')
    const mainPath = path.join(cppRepo, 'main.cpp')

    fs.writeFileSync(
      headerPath,
      'class OrderBook {\n public:\n  bool MatchOrder(int id);\n};\n'
    )
    fs.writeFileSync(
      implPath,
      '#include "order_book.h"\nbool OrderBook::MatchOrder(int id) {\n  return id > 0;\n}\n'
    )
    fs.writeFileSync(
      mainPath,
      '#include "order_book.h"\nint main() {\n  OrderBook ob;\n  return ob.MatchOrder(7) ? 0 : 1;\n}\n'
    )

    const cm = new SshControlMaster(path.join(tmpRoot, 'ctl-sym'))
    const sm = new SearchManager(cm, { onMatchBatch: () => {}, onDone: () => {} })
    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: cppRepo,
      color: '#fff',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    const res = await sm.querySymbolReferences(localEnv, cppRepo, {
      symbol: 'MatchOrder',
      currentFilePath: mainPath,
      currentLine: 4,
      language: 'cpp'
    })

    expect(res.occurrences.length).toBe(3)
    expect(res.occurrences[0].filePath).toBe(implPath)
    expect(res.occurrences[0].kind).toBe('definition')
    expect(res.occurrences[1].filePath).toBe(headerPath)
    expect(res.occurrences[1].kind).toBe('declaration')
    expect(res.occurrences[2].filePath).toBe(mainPath)
    expect(res.occurrences[2].kind).toBe('reference')
  })

  it('tracks VFS mtimeMs/size across external writes and batches SFTP symlink readdir resolution', async () => {
    const cm = new SshControlMaster(path.join(tmpRoot, 'ctl-sync'))
    const pool = new OpenSshSftpPool(cm)
    const vfs = new UnifiedVfs(cm)
    const localEnv: Environment = {
      id: 'local',
      kind: 'local',
      name: 'Local',
      defaultPath: tmpRoot,
      color: '#fff',
      useTmux: false,
      source: 'config',
      status: 'connected'
    }

    const targetFile = path.join(tmpRoot, 'live_sync_probe.txt')
    fs.writeFileSync(targetFile, 'initial-v1\n')
    const initialRead = await vfs.readFile(localEnv, targetFile)
    const initialStat = await vfs.stat(localEnv, targetFile)
    expect(initialRead.mtimeMs).toBe(initialStat.mtimeMs)
    expect(initialRead.size).toBe(initialStat.size)

    // Simulate an external write from CLI/agent with distinct size & mtime
    fs.writeFileSync(targetFile, 'updated-externally-by-cli-v2\n')
    const bumpedTime = new Date(Date.now() + 5000)
    fs.utimesSync(targetFile, bumpedTime, bumpedTime)
    const nextStat = await vfs.stat(localEnv, targetFile)
    expect(nextStat.mtimeMs).toBeGreaterThan(initialRead.mtimeMs)
    expect(nextStat.size).not.toBe(initialRead.size)

    // Verify OpenSshSftpPool.readdir resolves 20+ symlinks concurrently (batch size 16) and handles broken links
    const sshEnv: Environment = {
      id: 'ssh:mock',
      kind: 'ssh',
      name: 'MockSSH',
      host: 'example.invalid',
      defaultPath: '/work',
      color: '#fff',
      useTmux: true,
      source: 'config',
      status: 'connected'
    }
    let activeStats = 0
    let maxConcurrentStats = 0
    const rawItems = Array.from({ length: 22 }, (_, i) => ({
      filename: `link_${i}`,
      attrs: {
        mode: 0o120777,
        size: 12,
        mtime: 1700000000
      }
    }))
    ;(pool as any).getSession = async () => ({
      readdir: (_p: string, cb: (err: Error | null, list: any[]) => void) => cb(null, rawItems)
    })
    ;(pool as any).stat = async (_e: Environment, p: string) => {
      activeStats++
      maxConcurrentStats = Math.max(maxConcurrentStats, activeStats)
      await new Promise((r) => setTimeout(r, 5))
      activeStats--
      if (p.endsWith('link_21')) throw new Error('ENOENT broken symlink')
      return {
        isDirectory: () => p.endsWith('link_0') || p.endsWith('link_17')
      }
    }

    const listed = await pool.readdir(sshEnv, '/work')
    expect(listed.length).toBe(22)
    expect(maxConcurrentStats).toBeGreaterThan(1)
    expect(maxConcurrentStats).toBeLessThanOrEqual(16)
    // Directories resolved via symlink target sort first
    expect(listed[0].isDirectory).toBe(true)
    expect(listed[1].isDirectory).toBe(true)
    expect(listed.find((e) => e.name === 'link_21')?.isDirectory).toBe(false)
  })
})
