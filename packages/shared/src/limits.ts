/**
 * 上限値の正本。
 * スキーマ（zod）・サーバーの検証・テストのトークン予算が同じ数字を見るよう、ここにだけ書く。
 * 数字を変えるときは decisions.md と MCP ツールの説明文も合わせて見直すこと。
 */
export const LIMITS = {
  /** tldr は「本文を読むべきか」をエージェントが判断する材料。長いと検索結果の予算を食う。 */
  tldrMaxChars: 200,
  /** search_index の 1 行では tldr をここで切る（decisions §12: 10 件で 1,500 トークン以下）。 */
  searchTldrMaxChars: 150,
  /** search_index の 1 行に出すタグの数。残りは `+n` に畳む。 */
  searchTagsShown: 5,
  tagsMax: 20,
  tagMaxChars: 48,
  titleMaxChars: 200,
  pathMaxChars: 200,
  pathMaxDepth: 16,
  /** 本文の上限。エージェントが巨大なログを丸ごと貼るのを止めるため（UTF-8 のバイト数で見る）。 */
  bodyMaxBytes: 256 * 1024,
  opsMax: 50,
  relationsMax: 50,
  searchLimitMax: 25,
  searchLimitDefault: 10,
  fetchMaxCharsDefault: 8000,
  reasonMaxChars: 500,
  idempotencyKeyMaxChars: 100,
  statusMessageMaxChars: 1000,
  /**
   * get_graph / GET /api/graph でたどる段数の上限。4 段先まで広げると、ハブ（索引のノード）を 1 つ経由した
   * だけで全体が入ってしまい、「周辺」を見る意味が無くなるため。
   */
  graphDepthMax: 3,
  /** get_graph が返すノード数の既定と上限。text のトークン予算（GRAPH_TOKEN_BUDGET）と釣り合う数にしている。 */
  graphNodesDefault: 30,
  graphNodesToolMax: 100,
  /** 画面の既定と上限。SVG で描いて指で触れるのは数百個までで、それ以上は線が重なって読めない。 */
  graphNodesWebDefault: 200,
  graphNodesWebMax: 500,
  /**
   * GET /api/nodes/lookup で一度に引くパス・id の数。URL の長さ（パス 200 文字 × 件数）が
   * プロキシの上限（よくあるのは 8KB 前後）に近づかないよう抑え、多いときは画面が分けて引く。
   */
  lookupMax: 40,
  /** last_seen_at からこれだけ経ったセッションは「停止?」と表示する（decisions §13）。 */
  sessionStallMs: 15 * 60 * 1000,
  /**
   * report_status 以外のツール呼び出しでセッションの last_seen_at を進める間隔。呼ぶたびに書くと
   * 読むだけのツールまで書き込みになるので、この間隔より古いときだけ進める（イベントは足さない）。
   */
  sessionSeenThrottleMs: 60 * 1000,
  /**
   * これだけ報告の無い作業中のセッションは、サーバーが終わらせる。end を呼ばずに止まったエージェントや、
   * 終了のフックが無いクライアント（Antigravity）のセッションが「停止?」のまま溜まらないように。
   */
  sessionIdleEndMs: 2 * 60 * 60 * 1000,
  /**
   * report_status の start が auto / hook のセッションを引き継ぐのは、これより最近始まったものだけ。
   * 同じトークンで別の窓が前から動いているとき、その作業を自分の題名で上書きしないため
   * （エージェントは作業の初めに start を呼ぶので、自分のセッションはたいてい数分以内に始まっている）。
   */
  sessionAdoptWindowMs: 10 * 60 * 1000,
  /** project / app の repos に持てるリポジトリの数と、正規化したキーの長さ（GitLab の深いサブグループも入る長さ）。 */
  reposMax: 20,
  repoKeyMaxChars: 200,
  /**
   * claim_task のリースの既定の長さ。report_status の update（10 分おきを推奨）で延長されるので、
   * 2 回報告を落としても切れない長さにしている。短すぎると生きている作業が奪われ、長すぎると落ちた
   * エージェントのタスクがそのぶん止まる（セッションの終了でも空くので、長すぎる害は小さい）。
   */
  leaseMinutesDefault: 30,
  /** リースの上限。落ちたエージェントのタスクが、セッションの自動終了（sessionIdleEndMs）より長く止まらないように。 */
  leaseMinutesMax: 120,
  /**
   * 添付ファイルの既定の上限（decisions §22）。どれも設定（SYNAPSTOR_FILE_*）で変えられる。
   * 1 ファイルを小さめにしているのは、上流 mTLS でインターネットを渡る構成では大きな動画が遅く、
   * プロキシ（nginx）の client_max_body_size もこの値に合わせて上げる必要があるため。
   */
  fileMaxBytesDefault: 50 * 1024 * 1024,
  /** 全添付の合計（未参照のものも数える）。 */
  filesQuotaBytesDefault: 2 * 1024 * 1024 * 1024,
  /** /data の空きがこれを切ったら受けない。添付と DB は同じボリュームにあり、溢れると SQLite の書き込みが止まるため。 */
  filesMinFreeBytesDefault: 1024 * 1024 * 1024,
  /** 画像の一辺と画素数の上限。ヘッダだけ小さく中身が巨大な画像（ピクセル爆弾）で画面のタブを落とさないように。 */
  imageMaxSide: 16384,
  imageMaxPixels: 100_000_000,
  /** fetch_attachment が画像をそのまま返す上限。これより大きければメタデータだけ（縮小はしない。サーバーに画像処理を持たない）。 */
  fileInlineToolMaxBytes: 4 * 1024 * 1024,
  /** fetch_attachment がテキストとして返す上限（文字数）。 */
  fileTextToolMaxChars: 20000,
  fileNameMaxChars: 200,
  /**
   * MCP の attach_file（decisions §40）が受ける大きさ（復号後）の既定。Web の設定で変えられる（decisions §62）。/mcp の本文の上限（4MB）に base64 で収まり、
   * モデルが書ける量より十分大きい値。これより大きいものはシェルの `synapstor attach` で上げる。
   */
  fileToolUploadMaxBytes: 1024 * 1024,
  /**
   * Web の設定（decisions §62）で上げられる限り（MB）。attach_file は中身を JSON の文字列で受け、復号・検査の間は
   * 何重にもメモリに載るので低くする（compose は 512MB）。1 ファイルのほうは流して受けるので、ディスクと通信の都合だけ。
   */
  fileToolUploadCeilingMb: 20,
  fileMaxCeilingMb: 1024,
  /** メタデータを剥がす画像（JPEG・PNG・WebP）の大きさ。剥がす間は全量がメモリに載るので、1 ファイルの上限とは別に抑える。 */
  imageMaxBytes: 100 * 1024 * 1024,
  /** エージェント 1 人が上げた添付の合計の上限（全体の上限に対する割合）。1 つのエージェントで全体を埋めないように。 */
  filesAgentShare: 0.1,
  /** 全体がこの割合を超えたら、エージェントからの上げは断る（残りは人の分。人の Web の上げまで止めないように）。 */
  filesAgentCeiling: 0.8,
  /**
   * 共有（書き出し・取り込み、decisions §26）。1 回の書き出しのノード数と添付の合計。
   * Web で範囲を選ぶ単位（このノード以下）が大きすぎるときに、気付かず全体を出してしまわないように。
   */
  exportNodesMax: 2000,
  /** 1 回の書き出しに入れる添付の件数（マニフェストの files の行数）。 */
  exportFilesMax: 2000,
  exportFilesMaxBytes: 1024 * 1024 * 1024,
  /** 取り込みのアップロード（multipart の全体）。添付の上限より大きく、compose のメモリ（ストリームで tmp に書く）とは無関係。 */
  importUploadMaxBytes: 200 * 1024 * 1024,
  /**
   * zip の検査（信頼しない入力）。エントリ数・展開後の合計・1 エントリの圧縮率・マニフェストの大きさ。
   * エントリ数は「ノード + 添付 + bundle.json」が収まる数にする（書き出せる最大のバンドルを自分で読めないと困るため）。
   */
  zipEntriesMax: 2000 + 2000 + 1,
  zipExpandedMaxBytes: 1024 * 1024 * 1024,
  zipRatioMax: 200,
  bundleManifestMaxBytes: 4 * 1024 * 1024,
  /**
   * 1 回の取り込みで展開する .md の合計。添付（zipExpandedMaxBytes の大半）と違い、本文は文字列にして解析し、
   * 計画を返すまでメモリに持つ。2000 件 × 本文の上限をそのまま許すと serve（compose は 512MB）が落ちるため。
   */
  importBodiesMaxBytes: 64 * 1024 * 1024,
  /** 書き出した人の表示名（bundle.json の exported_by）。 */
  exportedByMaxChars: 100,
  /** 近いノード（GET /api/similar）の件数の上限と既定。 */
  similarLimitMax: 25,
  similarLimitDefault: 8,
  /** 重複の候補の組の上限（GET /api/similar/pairs）。 */
  similarPairsMax: 200,
  /** create_node の結果に添える「近い既存ノード」の件数（decisions §27。書き込みは止めない）。 */
  nearDuplicateWarnings: 2,
} as const
