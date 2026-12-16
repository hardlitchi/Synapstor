---
title: 同期エンジン仕様
kind: spec
tags: [sync, 設計]
status: published
# コメントも原文のまま残る
owner: "human:synaps"
---

# 同期エンジン仕様

この文書は、ミラー（`mirror/<path>.md`）と DB の同期を定める。
段落の途中の改行は、同じ段落の中の改行として扱う。
強制改行は行末に空白 2 つ  
またはバックスラッシュで書く\
ここまでが 1 段落。

> [!NOTE]
> 双方向同期は Phase 2 で扱う。
> Phase 1 は **DB → ミラー** の一方向。

> [!WARNING]
> `mirror/` を手で書き換えても DB には戻らない。

## 用語（定義）

| 用語 | 意味 | 備考 |
|:-----|:----:|-----:|
| ノード | 版管理される文書 | `nodes` 表 |
| 版 | 全文スナップショット | 追記のみ |
| 変更提案 | `proposed` の版 | 人が承認する |

## 処理の流れ

```mermaid
sequenceDiagram
  participant A as エージェント
  participant S as serve
  A->>S: propose_mutation
  S-->>A: rev=4
```

1. 版を INSERT する
2. head を更新する
   - `rev` を 1 増やす
   - `base_rev` と照合する
3. 索引を作り直す

- [x] 楽観ロック
- [ ] 双方向同期
  - [ ] 衝突の解決

## 計算量

差分の大きさを $n$、版の数を $m$ とすると、全体は次のとおり。

$$
T(n, m) = O(n \log m)
$$

```math
\sum_{i=1}^{m} n_i \le N
```

ハッシュは $`h = \mathrm{sha256}(x)`$ で求める[^hash]。

[^hash]: 衝突は無視できるものとする。

## 参照

詳しくは [設計決定][decisions] と [[guides/mirror|ミラーの手引き]]、
<https://example.com/sync> を参照。関連ノードは synapstor://node/01HZX3ABCDEF を見る。

[decisions]: ../decisions.md "設計決定"

## 見出し

同じ見出しは `-1` が付く。

## 見出し

二つ目。

<details>
<summary>補足</summary>

HTML のかたまりは 1 文字も変えずに残す。

</details>

---

最後の段落。_強調_ と __太字__ と ~~打ち消し~~、エスケープした \*記号\* と \| 縦棒。
