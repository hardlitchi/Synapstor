#!/usr/bin/env node
// synapstor コマンドの実行入口。終了コードは runCli が返す（serve は待ち受けたまま生き続ける）。
// `synapstor hook` はエージェントの操作のたびに動くので、server・core を読み込む main.js を通さずに処理する
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const run: Promise<number> =
  argv[0] === 'hook'
    ? import('./hooks.js').then(({ hookMain }) => hookMain(argv.slice(1), homedir()))
    : import('./main.js').then(({ runCli }) => runCli(argv))

run.then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    // フックは失敗してもエージェントを止めない（終了コード 0、何も出さない）
    if (argv[0] === 'hook') return
    console.error(error)
    process.exitCode = 1
  },
)
