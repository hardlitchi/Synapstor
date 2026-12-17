# セキュリティ方針

Synapstor は認証（パスキー・OAuth 2.1・接続トークン・mTLS）を持ち、外から届く構成でも動かせるため、脆弱性の報告を歓迎します。

## 報告のしかた

**公開の Issue・Discussion・PR には書かないでください。**
GitHub の [Private vulnerability reporting](https://docs.github.com/ja/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
（リポジトリの「Security」タブ →「Report a vulnerability」）から、非公開で報告してください。

報告には次を含めてください。

- 影響を受ける版（commit hash）と構成（`SYNAPSTOR_EXPOSE`、TLS / mTLS の有無、リバースプロキシの有無）
- 再現手順と、想定される影響（例: 認証の迂回、他人のノードの読み書き、作者のなりすまし）
- 可能なら修正案

## 対応の目安

個人で保守しているため、次は目安です。

| 段階 | 目安 |
| --- | --- |
| 受け取りの返事 | 7 日以内 |
| 影響の判断 | 14 日以内 |
| 修正の公開 | 深刻度による。修正後に GitHub Security Advisory で公開します |

## 対象

- このリポジトリのコード（`packages/*`、`plugins/*`、`docker/`、`compose.yaml`、`Dockerfile`）
- 文書どおりに設定したときの既定の挙動

次は対象外です。

- 利用者が `.env` で安全側の既定を外した構成（例: `SYNAPSTOR_ALLOW_INSECURE_HTTP=on` をインターネットに出す）
- リバースプロキシ・OS・Docker 自体の脆弱性
- 依存ライブラリの脆弱性で、Synapstor から到達できないもの（Dependabot で追います）

## 支援している版

1.0 より前は `main` の最新だけを直します。
