// vue-tsc を web 自身の typescript（5.x）で動かす。
// ルートの typescript 7 はネイティブ実装で JS の API（typescript/lib/tsc）を持たず、
// 巻き上げられた vue-tsc がそれを読むと起動できないため、tsc の場所をここから解決して渡す。
// vue-tsc が typescript 7 に対応したら、このファイルを消して package.json を `vue-tsc --noEmit` に戻す。
const tscPath = require.resolve('typescript/lib/tsc', { paths: [__dirname] })
require('vue-tsc').run(tscPath)
